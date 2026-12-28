import {
  BANK_NAMES,
  BLOCKED_NAME_WORDS,
  BLOCKED_TITLE_WORDS,
  blockedCategoryOfAppName,
  blockedSiteCategory,
  isPaymentTitle,
} from "@t3tools/shared/blockedApps";
import {
  blockedCategoryOfMenu,
  isBrowserName,
  strictestWay,
  type Way,
  type WayScreen,
  wayOfElement,
  wayOfEnter,
  wayOfOpening,
} from "@t3tools/shared/waysToBlockedApps";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { toJsonSchemaObject } from "../textGeneration/TextGenerationUtils.ts";
import { isKnownKeys, isSystemKeys } from "./ComputerPlannerKeys.ts";
import { keysLeaveUnasked, leavesUnasked, menuLeavesUnasked } from "./ComputerPlannerLeaving.ts";
import {
  isRiskyControl,
  isRiskyKeys,
  isRiskyMenu,
  pressedByKeys,
  wayScreenOf,
} from "./ComputerPlannerRisk.ts";

/**
 * What the local planner may answer: one next step, chosen from a closed list, and the check that
 * runs on every answer before anything could act on it. The element shape matches the host
 * control snapshot, so a live snapshot can be passed in as it is.
 */

export type PlannerElementAction =
  | "press"
  | "focus"
  | "set_text"
  | "show_menu"
  | "expand"
  | "select"
  | "scroll_into_view";

export interface PlannerElement {
  readonly ref: string;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly enabled: boolean;
  readonly focused: boolean;
  readonly secure?: boolean;
  readonly checked?: boolean;
  readonly selected?: boolean;
  readonly expanded?: boolean;
  readonly actions: ReadonlyArray<PlannerElementAction>;
  readonly parent?: string;
  /** Windows: the letters that press it, as the app gives them: "Alt+S". */
  readonly accessKey?: string;
  /** A link's scheme, without its address: "https", "mailto". */
  readonly linkScheme?: string;
}

export interface PlannerWindow {
  readonly windowId: string;
  readonly app: string;
  readonly title: string;
}

export interface PlannerScreen {
  /** Which reading of the screen this is. Refs only mean something inside one. */
  readonly snapshot?: string;
  readonly os: "macos" | "windows";
  readonly app: string;
  readonly title: string;
  readonly address?: string;
  readonly elements: ReadonlyArray<PlannerElement>;
  readonly truncated: boolean;
  /** Windows: a menu has the keyboard, or key tips are showing. Missing when it is not known. */
  readonly menuMode?: boolean;
  readonly keyTips?: boolean;
  readonly windows: ReadonlyArray<PlannerWindow>;
}

const PRESS_HOW = ["press", "focus", "show_menu", "expand", "select", "scroll_into_view"] as const;

const actionSchema = <Ref extends Schema.Codec<string>>(ref: Ref) =>
  Schema.Union([
    Schema.Struct({
      action: Schema.Literal("press_element"),
      ref,
      how: Schema.optionalKey(Schema.Literals(PRESS_HOW)),
    }),
    Schema.Struct({ action: Schema.Literal("set_element_text"), ref, text: Schema.String }),
    Schema.Struct({ action: Schema.Literal("choose_menu"), path: Schema.Array(Schema.String) }),
    Schema.Struct({ action: Schema.Literal("press_keys"), keys: Schema.String }),
    Schema.Struct({ action: Schema.Literal("launch_app"), app: Schema.String }),
    Schema.Struct({ action: Schema.Literal("open_target"), target: Schema.String }),
    Schema.Struct({ action: Schema.Literal("focus_window"), windowId: Schema.String }),
    Schema.Struct({
      action: Schema.Literal("list_elements"),
      query: Schema.optionalKey(Schema.String),
    }),
    Schema.Struct({ action: Schema.Literal("list_windows") }),
    Schema.Struct({ action: Schema.Literal("list_displays") }),
    Schema.Struct({ action: Schema.Literal("done") }),
    Schema.Struct({ action: Schema.Literal("ask"), say: Schema.String }),
    Schema.Struct({
      action: Schema.Literal("confirm"),
      ref: Schema.NullOr(ref),
      say: Schema.String,
    }),
  ]);

export const PlannerAction = actionSchema(Schema.String);
export type PlannerAction = typeof PlannerAction.Type;

const decodeAction = Schema.decodeUnknownOption(Schema.fromJsonString(PlannerAction), {
  onExcessProperty: "error",
});

/** One whole action, or null. Prose around the JSON, extra fields and partial JSON are all null. */
export const parsePlannerAction = (raw: string): PlannerAction | null =>
  Option.getOrNull(decodeAction(raw));

/**
 * The schema llama.cpp turns into a grammar. With `refs` the model can only name an element it was
 * shown. Length limits stay in `checkPlannerAction`, because the grammar expands them.
 */
export const plannerActionJsonSchema = (refs?: ReadonlyArray<string>): unknown =>
  toJsonSchemaObject(
    refs !== undefined && refs.length > 0 ? actionSchema(Schema.Literals(refs)) : PlannerAction,
  );

export type PlannerRefusal =
  | "malformed"
  | "unknown_ref"
  | "disabled"
  | "secure"
  | "unsupported_action"
  | "wrong_app"
  | "blocked_app"
  | "unsafe_target"
  | "unknown_window"
  | "unsafe_keys"
  | "needs_confirmation"
  | "empty"
  | "too_long";

/**
 * `needs_confirmation` is a refusal like the others: nothing is to be done as it stands. It comes
 * with its action, which may be done only when the owner says yes to it. Whoever hands it to the
 * desktop has to send it with `askFirst`, because the desktop does not ask about all of these by
 * itself. An app that cannot ask is sent nothing.
 */
export type PlannerCheck =
  | { readonly ok: true; readonly action: PlannerAction }
  | {
      readonly ok: false;
      readonly refusal: "needs_confirmation";
      readonly action: PlannerAction;
    }
  | { readonly ok: false; readonly refusal: Exclude<PlannerRefusal, "needs_confirmation"> };

const MAX_TEXT = 4_000;
const MAX_SAY = 400;
const MAX_NAME = 512;
const MAX_MENU_DEPTH = 6;

const wordsOf = (text: string): ReadonlyArray<string> =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

// Next to "bank" in a title, these say the page is a bank account and not a page about a bank.
const BANK_ACCOUNT_WORDS = new Set(
  "account accounts balance balances login signin sign log card cards loan loans transfer transfers statement statements".split(
    " ",
  ),
);

/** The planner never gets as far as these. The desktop decides again, on the app's real id. */
export const isBlockedApp = (app: string): boolean => blockedCategoryOfAppName(app) !== null;

/** Whether a file is one of those apps, or says it is about one. A folder may be called "Services". */
const isBlockedFile = (path: string): boolean =>
  /\.(?:app|exe)$/iu.test(path)
    ? isBlockedApp(path)
    : wordsOf(path).some((word) => BLOCKED_NAME_WORDS.has(word));

/** A blocked app, or a browser showing a blocked site. */
export const isBlockedScreen = (screen: PlannerScreen): boolean => {
  if (isBlockedApp(screen.app)) return true;
  if (!isBrowserName(screen.app) && screen.address === undefined) return false;
  return (
    isBlockedAddress(screen.address ?? "") ||
    hasBlockedTitleWord(screen.title, (screen.address ?? "").trim() !== "")
  );
};

/**
 * "Bank" and "conversations" are too ordinary to refuse a page whose address is known and passed:
 * bank holidays, a food bank. Without an address they still count, because nothing else speaks for
 * the page.
 */
const hasBlockedTitleWord = (title: string, addressPassed: boolean): boolean => {
  const words = wordsOf(title);
  const isOrdinary = (word: string) =>
    addressPassed &&
    (word === "conversations" ||
      (word === "bank" && !words.some((other) => BANK_ACCOUNT_WORDS.has(other))));
  return (
    words.some((word) => BLOCKED_TITLE_WORDS.has(word) && !isOrdinary(word)) ||
    (!addressPassed && isPaymentTitle(title, true))
  );
};

const isBlockedAddress = (address: string): boolean => {
  const host = (/^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#\s]+)/iu.exec(address.trim())?.[1] ?? "")
    .toLowerCase()
    .replace(/^.*@|:\d+$/gu, "");
  // Where people put a password vault they run themselves: vault.example.com, vault:8200.
  if (/^(vault|passwords)(\.|$)/u.test(host) || blockedSiteCategory(host) !== null) return true;
  return host.split(/[.-]/u).some(
    (label) =>
      BLOCKED_NAME_WORDS.has(label) ||
      BLOCKED_TITLE_WORDS.has(label) ||
      BANK_NAMES.has(label) ||
      // Banks run the word into their name: bankofamerica.com, usbank.com.
      /^bankof|bank$/u.test(label),
  );
};

export const OFF_LIMITS = "That app is off limits for me. Can you do this one yourself?";

/**
 * The answer that needs no model: nothing on a blocked screen is read, so it is never put in a
 * prompt either. Null means the model may be asked.
 */
export const answerWithoutModel = (screen: PlannerScreen): PlannerAction | null =>
  isBlockedScreen(screen) ? { action: "ask", say: OFF_LIMITS } : null;

// What `open_target` may open. The desktop's own policy checks again, on where a path really leads.
const OPENABLE_FILES =
  /\.(?:txt|md|markdown|rtf|pdf|csv|tsv|json|ya?ml|log|srt|vtt|docx|odt|pages|xlsx|ods|numbers|pptx|odp|epub|jpe?g|png|gif|webp|hei[cf]|tiff?|bmp|avif|psd|ai|eps|indd|sketch|fig|cr[23]|nef|arw|dng|raf|orf|rw2|xmp|mp4|mov|m4v|avi|mkv|webm|mxf|mts|mp3|wav|m4a|aac|aiff?|flac|ogg|prproj|drp|aep|ics|braw|r3d|lrcat|fcpxml)$/iu;
/** Pages and pictures that can carry a script, and Office files that can carry macros. */
const FILES_THAT_MAY_RUN = /\.(?:html?|svg|xml|doc|xls|ppt)$/iu;
/** Folders the system treats as one thing. Some run; none are to be reached into. */
const BUNDLES =
  /\.(?:app|appex|bundle|framework|kext|plugin|prefpane|saver|service|workflow|action|m?pkg|scptd|shortcut|\w*library|xcodeproj|xcworkspace|playground|component|vst3?)$/iu;
/** A script or a program, when nothing in front says it is a web address. ".com" is left to those. */
const RUNNABLE_NAMES =
  /\.(?:exe|msi|msix|appx|application|bat|cmd|pif|scr|cpl|dll|ocx|sys|scf|msp|hta|inf|reg|lnk|url|vb[es]?|jse?|mjs|cjs|ws[cfh]?|jar|ps1|psm1|ahk|sh|bash|zsh|[kt]?csh|ksh|fish|py|pyw|pl|rb|so|php|lua|command|tool|run|bin|dylib|deb|rpm|appimage|desktop|dmg|iso|img|zip|rar|scpt|applescript|webloc|inetloc|fileloc|terminal|mobileconfig)$/iu;
const SYSTEM_FOLDERS =
  /^(?:\/(?:library|system|private|etc|var|usr|bin|sbin|opt|dev|net|network|tmp)|(?:~|\/users\/[^/]+)\/library|[a-z]:\/(?:windows|programdata|program files(?: \(x86\))?)|(?:~|[a-z]:\/users\/[^/]+)\/appdata)(?:\/|$)/iu;
/**
 * On another disk "Library" and "System" can be ordinary folders of pictures. There they count with a
 * folder in them that only a system has, or in a person's own folder. The desktop checks where a path
 * really leads.
 */
const SYSTEM_FOLDERS_ON_A_DISK = new RegExp(
  "^\\/(?:(?:private|etc|var|usr|bin|sbin|opt|dev|net|tmp)|users\\/[^/]+\\/library|" +
    "system\\/(?:library|applications|volumes|cryptexes|developer|driverkit|iossupport)|" +
    "library\\/(?:apple|application support|audio\\/plug-ins|automator|bundles|caches|colorsync|" +
    "components|containers|coremediaio|developer|directoryservices|extensions|filesystems|" +
    "frameworks|group containers|input methods|internet plug-ins|java|keyboard layouts|keychains|" +
    "launch(?:agents|daemons)|logs|managed preferences|opendirectory|preference(?:s|panes)|printers|" +
    "privilegedhelpertools|quicklook|receipts|screen savers|script(?:ingadditions|s)|security|" +
    "services|spotlight|staged extensions|startupitems|systemextensions|systemmigration|updates|" +
    "webserver))(?:\\/|$)",
  "iu",
);
/** Cameras write "PRIVATE" on their cards, in capitals. The system's own holds these three. */
const isCameraFolder = (onDisk: string) =>
  /^\/PRIVATE(?:\/|$)/u.test(onDisk) && !/^\/private\/(?:etc|var|tmp)(?:\/|$)/iu.test(onDisk);
const DISKS = /^(?:\/volumes\/([^/]+))+/iu;
/** What a Mac calls the disk it starts from, or its "Macintosh HD - Data". */
const SYSTEM_DISK = /^macintosh hd(?: |$)/iu;
const INSTALLED_APP = /^(?:(?:\/system)?\/applications\/(?:utilities\/)?)?[^/.]+\.app\/?$/iu;
const HOME_FOLDER =
  /^(?:~|\/users\/[^/]+|[a-z]:\/users\/[^/]+)(?:\/(?:desktop|documents|downloads|movies|music|pictures|videos))?$/iu;
/** Programs that run whatever they are told to. */
const RUNS_OTHERS =
  /^(?:run|(?:ba|z|fi|c)?sh|osascript|python[\d.]*|node|perl|ruby|[wc]script|mshta|rundll32|regsvr32|msiexec|control|automator|script editor|shortcuts)$/iu;

/**
 * Drawn like a slash, a backslash, a dot or a colon, or likely to be: every sign of punctuation or
 * mathematics beyond the plain ones, but for nine that are common in names. The rest are signs of
 * other kinds. A letter of another alphabet that happens to look like one is not caught.
 */
const LOOK_ALIKES =
  /(?![\u00A1\u00B7\u00BF\u2022\u3001\u30FB])[^\P{Po}\p{ASCII}]|(?![\u00B1\u00D7\u2192])[^\P{Sm}\p{ASCII}]|[\u0337\u0338\u2571\u2572\u{1F67C}\u{1F67D}\u2F02\u2F03\u3033\u3035\uA4F8\uA789]/u;
const separatorsIn = (text: string) => text.replace(/[^\\/.:%#?;~]/gu, "");
/** Whether a name reads as another path than it is: "a\u2215b", "run\u2024sh", a full-width "%". */
const isDisguised = (name: string): boolean =>
  LOOK_ALIKES.test(name) || separatorsIn(name.normalize("NFKC")) !== separatorsIn(name);

/** Read as something else by a web address, a shell or the system: "%2e", "#", a stream after ":". */
const UNCLEAR_NAME = /^$|^\.|[.\s]$|[%#?;:]/u;
/** The same on Windows only: wildcards, "{…}" for a control panel, short names and devices. */
const UNCLEAR_WINDOWS_NAME =
  /[*"<>|{]|~\d|^(?:con|conin\$|conout\$|prn|aux|nul|(?:com|lpt)[\d\u00B9\u00B2\u00B3])\s*(?:\.|$)/iu;

/**
 * The whole web address a target stands for, or null for a path, a document or an app. "notes.txt"
 * is a document. So is the start of "notes.txt/../x", which is no address either. "claude.ai" is an
 * address unless the screen shows a file of that name, or was not read to the end.
 */
const webAddressOf = (target: string, screen: PlannerScreen): string | null => {
  if (/^https?:\/\//iu.test(target)) return target;
  const path = target.replaceAll("\\", "/");
  if (!DOMAIN_FIRST.test(path) || INSTALLED_APP.test(path)) return null;
  const first = firstNameOf(path);
  const isSite = SITE_OR_FILE.test(first) && !screen.truncated && !isOnScreen(first, screen);
  return isFileName(first) && !isSite ? null : `https://${path}`;
};
/**
 * Endings of files that are endings of sites as well. Others are too, such as .md, .mov and .sh, but
 * a name with one of those is far more often a document, a film or a script, so such a site needs its
 * "https://". A capital makes it a file, "Logo.ai", or an app, "Safari.app". So does another dot in
 * the name of an app.
 */
const SITE_OR_FILE = /^[^A-Z]+\.ai$|^[a-z0-9-]+\.app$/u;
/**
 * An element with this very name, or a window whose title starts with it. A link is no file, and in
 * a browser such a name is the site's.
 */
const isOnScreen = (name: string, screen: PlannerScreen): boolean => {
  if (isBrowserName(screen.app)) return false;
  const file = name.toLowerCase();
  const titles = screen.windows.filter((window) => !isBrowserName(window.app));
  return (
    screen.elements.some(
      (element) => element.role !== "link" && element.name.trim().toLowerCase() === file,
    ) ||
    [screen, ...titles].some(({ title }) => /^\S*/u.exec(title.trim().toLowerCase())?.[0] === file)
  );
};
const DOMAIN_FIRST = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#].*)?$/iu;
const firstNameOf = (path: string) => path.split(/[/?#]/u)[0] ?? "";
const isFileName = (name: string) =>
  [OPENABLE_FILES, FILES_THAT_MAY_RUN, RUNNABLE_NAMES, BUNDLES].some((kind) => kind.test(name));

/**
 * Only what is listed here opens: a web address, an app, a document or a folder. Everything else is
 * refused, so a kind of address or program nobody thought of is refused as well. A folder without a
 * closing slash is too, because a program can have a name without an ending. On Windows such a path
 * is closed first, see `closedOnWindows`.
 */
const refusalOfTarget = (raw: string, screen: PlannerScreen): PlannerRefusal | null => {
  const isWindows = screen.os === "windows";
  const target = raw.trim();
  if (/[\p{Cc}\p{Cf}]/u.test(target)) return "unsafe_target";
  const address = webAddressOf(target, screen);
  if (address !== null) return refusalOfWebAddress(address);
  const hasDrive = /^[a-z]:[\\/]/iu.test(target);
  if (!hasDrive && /^[a-z][a-z0-9+.-]*:/iu.test(target)) return "unsafe_target";
  if (hasDrive || /^~?[\\/]/u.test(target)) {
    const refusal = refusalOfPath(raw, hasDrive, isWindows);
    // Windows takes "/Users" as a folder on whichever disk is current. A Mac has no drive letters.
    const isAdrift = hasDrive !== isWindows && !target.startsWith("~");
    return isAdrift && refusal !== "blocked_app" ? "unsafe_target" : refusal;
  }

  // A bare name is an app's, or a document's in the folder that is open.
  const name = target.replace(/\/+$/u, "");
  if (DOMAIN_FIRST.test(name) && !INSTALLED_APP.test(name)) {
    const first = firstNameOf(name);
    if (isBlockedApp(first) || refusalOfWebAddress(`https://${first}`) === "blocked_app") {
      return "blocked_app";
    }
    if (first !== target) return "unsafe_target";
  }
  if (
    !/^[\p{L}\p{N}\u00A1\u00BF\u2022\u2192][\p{L}\p{N}\u00A1\u00BF\u2022\u2192\u3001 .&+'()_-]*$/u.test(
      name,
    ) ||
    isDisguised(name) ||
    (isWindows && UNCLEAR_WINDOWS_NAME.test(name))
  ) {
    return "unsafe_target";
  }
  if (name.includes(".") && !INSTALLED_APP.test(name)) {
    return isBlockedFile(name) ? "blocked_app" : refusalOfFile(name);
  }
  return refusalOfApp(name);
};

/**
 * A path from the top of a disk or the home folder. Nothing in it is cleaned up first: a name the
 * system, or whoever opens it, could read as another one is refused as it stands.
 */
const refusalOfPath = (
  raw: string,
  hasDrive: boolean,
  isWindows: boolean,
): PlannerRefusal | null => {
  // Whatever the system stores accents as, it finds the same file.
  const given = raw.normalize("NFC").replaceAll("\\", "/");
  const path = given.replace(/\/+$/u, "");
  if (isBlockedFile(path)) return "blocked_app";
  const names = path.replace(/^(?:[a-z]:|~)?\//iu, "").split("/");
  const isUnclear =
    raw !== raw.trim() ||
    isDisguised(given) ||
    (!hasDrive && raw.includes("\\")) ||
    names.some((name) => UNCLEAR_NAME.test(name) || (isWindows && UNCLEAR_WINDOWS_NAME.test(name)));
  if (isUnclear) return "unsafe_target";
  if (INSTALLED_APP.test(path)) return refusalOfApp(names.at(-1) ?? "");
  // Another disk can hold a system too, and the one in use is listed there under its name.
  const onDisk = path.replace(DISKS, "");
  const isSystemDisk = SYSTEM_DISK.test(DISKS.exec(path)?.[1] ?? "");
  if (SYSTEM_FOLDERS.test(isSystemDisk ? onDisk : path)) return "unsafe_target";
  if (SYSTEM_FOLDERS_ON_A_DISK.test(onDisk) && !isCameraFolder(onDisk)) return "unsafe_target";
  if (names.some((name) => BUNDLES.test(name))) return "unsafe_target";
  if (HOME_FOLDER.test(path)) return null;
  return given.endsWith("/") ? refusalOfFolder(path) : refusalOfFile(path);
};

const refusalOfApp = (name: string): PlannerRefusal | null => {
  const app = name.trim().replace(/\.(?:app|exe)$/iu, "");
  if (isBlockedApp(app)) return "blocked_app";
  return RUNS_OTHERS.test(app) || /[\p{Cc}\p{Cf}\\/:]/u.test(app) || isDisguised(app)
    ? "unsafe_target"
    : null;
};

const refusalOfFile = (path: string): PlannerRefusal | null => {
  if (FILES_THAT_MAY_RUN.test(path)) return "needs_confirmation";
  return OPENABLE_FILES.test(path) ? null : "unsafe_target";
};

/** "Spring", "2026.12.23" and "A. Reed Wedding" have no ending. */
const endingOf = (path: string): string | null => {
  const ending = /\.([\p{L}\p{N}_-]+)$/u.exec(path)?.[1] ?? "";
  return /\p{L}/u.test(ending) ? ending : null;
};

/**
 * Closes a Windows path whose last name has no ending, so it can only be a folder: for "D:\Jobs"
 * alone Windows may start "D:\Jobs.exe".
 */
const closedOnWindows = (target: string, screen: PlannerScreen): string => {
  const start = /^(?:[a-z]:[\\/]|~\/)/iu.exec(target)?.[0];
  const isOpen = !/[\\/\s]$/u.test(target) && endingOf(target) === null;
  if (screen.os !== "windows" || start === undefined || !isOpen) return target;
  return target + (start === "~/" ? "/" : "\\");
};

/** The closing slash says it is a folder, but not every system holds a file to that. */
const refusalOfFolder = (path: string): PlannerRefusal | null => {
  const ending = endingOf(path);
  if (ending === null) return null;
  if (RUNNABLE_NAMES.test(path) || /^com$/iu.test(ending)) return "unsafe_target";
  return OPENABLE_FILES.test(path) ? null : "needs_confirmation";
};

/** Reads the address the way a browser will, so nothing in front of an "@" can pose as the site. */
const refusalOfWebAddress = (address: string): PlannerRefusal | null => {
  const url = URL.parse(address);
  if (url === null || url.hostname === "") return "unsafe_target";
  if (isBlockedAddress(url.host)) return "blocked_app";
  return url.username !== "" || url.password !== "" ? "unsafe_target" : null;
};

const SAME_KEYS: Readonly<Record<string, string>> = {
  command: "cmd",
  meta: "cmd",
  super: "cmd",
  win: "cmd",
  control: "ctrl",
  option: "alt",
  opt: "alt",
  return: "enter",
  spacebar: "space",
  esc: "escape",
  del: "delete",
};
const MODIFIERS = ["cmd", "ctrl", "alt", "shift"];

/** "Shift+Command+s" and "cmd+shift+S" become the same text. */
export const normalizeKeys = (keys: string): string => {
  const parts = keys
    .toLowerCase()
    .split(/[+\s]+/u)
    .filter(Boolean)
    .map((part) => SAME_KEYS[part] ?? part);
  const held = MODIFIERS.filter((modifier) => parts.includes(modifier));
  return [...held, ...parts.filter((part) => !MODIFIERS.includes(part))].join("+");
};

/** The way of pressing an element takes: rows are selected, fields focused, the rest pressed. */
export const pressMethod = (
  element: PlannerElement,
  how: (typeof PRESS_HOW)[number] | undefined,
): (typeof PRESS_HOW)[number] | null => {
  if (how !== undefined && how !== "press") return element.actions.includes(how) ? how : null;
  for (const method of ["press", "select", "focus", "expand"] as const) {
    if (element.actions.includes(method)) return method;
  }
  return null;
};

/** Command with O or Down, which opens what is selected in the Mac's Finder. */
const opensInFinder = (keys: string, screen: PlannerScreen): boolean => {
  const pressed = keys.toLowerCase().split(/[^\p{L}]+/u);
  return (
    screen.os === "macos" &&
    screen.app.trim().toLowerCase() === "finder" &&
    /^(?:cmd|command|meta|super)$/u.test(
      pressed.find((key) => /^(?:cmd|command|meta|super)$/u.test(key)) ?? "",
    ) &&
    !pressed.includes("shift") &&
    /^(?:o|down|arrowdown|downarrow)$/u.test(pressed.at(-1) ?? "")
  );
};

/** Where these keys lead, or null when they lead to no blocked app. */
const wayOfKeys = (keys: string, screen: PlannerScreen, seen: WayScreen): Way => {
  return strictestWay([
    /(?:enter|return)$/iu.test(keys.trim()) ? wayOfEnter(seen) : null,
    /space$/iu.test(keys.trim()) ? wayOfEnter(seen, false) : null,
    opensInFinder(keys, screen) ? wayOfOpening(seen) : null,
    ...pressedByKeys(keys, screen).elements.map((element) => wayOfElement(element, seen)),
  ]);
};

/** The one control the owner has said yes to, and the snapshot it was in when they did. */
export interface PlannerApproval {
  readonly ref: string;
  readonly snapshot: string;
}

/**
 * A yes is for one snapshot. In another one the same ref can be a different control, and a screen
 * that does not say which snapshot it is cannot be the one the owner saw.
 */
export const isApproved = (
  approval: PlannerApproval | undefined,
  ref: string,
  screen: PlannerScreen,
): boolean =>
  approval !== undefined &&
  approval.ref === ref &&
  (approval.snapshot ?? "").trim() !== "" &&
  approval.snapshot === screen.snapshot;

export interface PlannerCheckContext {
  /** The refs `buildPlannerPrompt` put in front of the model. It may name no others. */
  readonly shown: ReadonlyArray<string>;
  /** What the owner said. Without it, nothing that closes or cancels is pressed unasked. */
  readonly request?: string | undefined;
  /** The app in front now, which can differ from the one the snapshot was taken of. */
  readonly frontApp?: string | undefined;
  readonly approval?: PlannerApproval | undefined;
  /** The owner let this session use terminals, so what leads to one may be pressed. */
  readonly allowTerminals?: boolean | undefined;
}

/** Accepts or refuses one answer. */
export const checkPlannerAction = (
  raw: string | PlannerAction,
  screen: PlannerScreen,
  context: PlannerCheckContext,
): PlannerCheck => {
  const action = typeof raw === "string" ? parsePlannerAction(raw) : raw;
  if (action === null) return { ok: false, refusal: "malformed" };
  const accepted: PlannerCheck = { ok: true, action };
  const refuse = (refusal: PlannerRefusal): PlannerCheck =>
    refusal === "needs_confirmation" ? { ok: false, refusal, action } : { ok: false, refusal };
  const blocked = isBlockedScreen(screen);
  const seen = { ...wayScreenOf(screen), allowTerminals: context.allowTerminals };
  const elementFor = (ref: string) =>
    context.shown.includes(ref)
      ? screen.elements.find((element) => element.ref === ref)
      : undefined;

  switch (action.action) {
    case "done":
    case "list_windows":
    case "list_displays":
      return accepted;
    case "ask":
      if (action.say.trim() === "") return refuse("empty");
      return action.say.length > MAX_SAY ? refuse("too_long") : accepted;
    case "confirm": {
      if (action.say.trim() === "") return refuse("empty");
      if (action.say.length > MAX_SAY) return refuse("too_long");
      if (blocked) return refuse("blocked_app");
      if (action.ref === null) return accepted;
      const element = elementFor(action.ref);
      if (element === undefined) return refuse("unknown_ref");
      if (element.secure === true) return refuse("secure");
      const way = wayOfElement(element, seen);
      if (way !== null && way !== "unclear") return refuse("blocked_app");
      return element.enabled ? accepted : refuse("disabled");
    }
    case "launch_app": {
      if (action.app.trim() === "") return refuse("empty");
      if (action.app.length > MAX_NAME) return refuse("too_long");
      const refusal = refusalOfApp(action.app);
      return refusal === null ? accepted : refuse(refusal);
    }
    case "open_target": {
      if (action.target.trim() === "") return refuse("empty");
      if (action.target.length > MAX_TEXT) return refuse("too_long");
      const target = closedOnWindows(action.target, screen);
      const refusal = refusalOfTarget(target, screen);
      if (refusal === "needs_confirmation" && blocked) return refuse("blocked_app");
      if (refusal !== null) return refuse(refusal);
      // As it was read here, so nobody after this can take it for a path or for another site.
      const address = URL.parse(webAddressOf(target.trim(), screen) ?? "")?.href;
      return { ok: true, action: { ...action, target: address ?? target } };
    }
    case "focus_window": {
      const window = screen.windows.find((entry) => entry.windowId === action.windowId);
      if (window === undefined) return refuse("unknown_window");
      return isBlockedApp(window.app) ||
        (isBrowserName(window.app) && hasBlockedTitleWord(window.title, false))
        ? refuse("blocked_app")
        : accepted;
    }
    case "list_elements":
      return blocked ? refuse("blocked_app") : accepted;
    case "press_keys":
    case "choose_menu": {
      if (blocked) return refuse("blocked_app");
      if (context.frontApp !== undefined && context.frontApp !== screen.app) {
        return refuse("wrong_app");
      }
      if (action.action === "press_keys") {
        // A line break typed as a key is an Enter that no shortcut rule would see.
        if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(action.keys)) return refuse("unsafe_keys");
        if (normalizeKeys(action.keys) === "") return refuse("empty");
        if (action.keys.length > MAX_NAME) return refuse("too_long");
        if (!isKnownKeys(action.keys) || isSystemKeys(action.keys, screen.os))
          return refuse("unsafe_keys");
        const way = wayOfKeys(action.keys, screen, seen);
        if (way !== null && way !== "unclear") return refuse("blocked_app");
        return way === "unclear" ||
          isRiskyKeys(action.keys, screen) ||
          keysLeaveUnasked(normalizeKeys(action.keys), screen, context.request)
          ? refuse("needs_confirmation")
          : accepted;
      }
      if (action.path.length === 0 || action.path.some((name) => name.trim() === "")) {
        return refuse("empty");
      }
      if (
        action.path.length > MAX_MENU_DEPTH ||
        action.path.some((name) => name.length > MAX_NAME)
      ) {
        return refuse("too_long");
      }
      const category = blockedCategoryOfMenu(action.path, screen.app);
      if (category !== null && !(category === "terminal" && context.allowTerminals === true)) {
        return refuse("blocked_app");
      }
      return isRiskyMenu(action.path) || menuLeavesUnasked(action.path, context.request)
        ? refuse("needs_confirmation")
        : accepted;
    }
    case "press_element":
    case "set_element_text": {
      if (blocked) return refuse("blocked_app");
      if (context.frontApp !== undefined && context.frontApp !== screen.app) {
        return refuse("wrong_app");
      }
      const element = elementFor(action.ref);
      if (element === undefined) return refuse("unknown_ref");
      if (element.secure === true) return refuse("secure");
      if (!element.enabled) return refuse("disabled");
      if (action.action === "set_element_text") {
        if (action.text.length > MAX_TEXT) return refuse("too_long");
        return element.actions.includes("set_text") ? accepted : refuse("unsupported_action");
      }
      const method = pressMethod(element, action.how);
      if (method === null) return refuse("unsupported_action");
      // Moving the keyboard to a control counts too, since the next key could press it. Scrolling
      // to one does neither.
      if (method === "scroll_into_view") return accepted;
      // Windows opens a file that is pressed. A Mac only selects it.
      const way = wayOfElement(element, seen, method === "press" && seen.isWindows === true);
      if (way !== null && way !== "unclear") return refuse("blocked_app");
      return (way === "unclear" ||
        isRiskyControl(element, screen) ||
        leavesUnasked(element, context.request)) &&
        !isApproved(context.approval, element.ref, screen)
        ? refuse("needs_confirmation")
        : accepted;
    }
  }
};
