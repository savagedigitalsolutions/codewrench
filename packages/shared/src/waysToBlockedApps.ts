import {
  BLOCKED_NAME_WORDS,
  type BlockedCategory,
  blockedCategoryOfAppName,
  blockedCategoryOfScheme,
  isEditorName,
  isWholeBlockedName,
  STAYS_IN_BROWSER,
  strictestCategory,
} from "./blockedApps.ts";
import { type MenuElement, menusShown } from "./openMenu.ts";

/**
 * Whether a press, a menu or a key on an allowed app's screen would bring up a blocked app. The
 * desktop and the planner both ask here, so they give the same answer.
 */

/** What this reads of an element. A field that is missing was not read, and says nothing. */
export interface WayElement extends MenuElement {
  readonly name: string;
  readonly value?: string | undefined;
  readonly selected?: boolean | undefined;
  readonly actions: ReadonlyArray<string>;
  readonly accessKey?: string | undefined;
  readonly linkScheme?: string | undefined;
}

export interface WayScreen {
  readonly app: string;
  readonly isWindows: boolean;
  /** For a browser its name does not give away. */
  readonly isBrowser?: boolean | undefined;
  readonly title?: string | null | undefined;
  readonly address?: string | null | undefined;
  readonly elements: ReadonlyArray<WayElement>;
  /** Some of the window is not on the list. */
  readonly truncated: boolean;
  readonly menuMode?: boolean | undefined;
  readonly keyTips?: boolean | undefined;
  /** The owner let this session use terminals, so what leads to one is no way to a blocked app. */
  readonly allowTerminals?: boolean | undefined;
}

/** The kind of app it leads to, `unclear` when only the owner can tell, or null when nowhere. */
export type Way = BlockedCategory | "unclear" | null;

/** A blocked app wins, then what nobody can tell. */
export const strictestWay = (ways: ReadonlyArray<Way>): Way =>
  strictestCategory(ways.map((way) => (way === "unclear" ? null : way))) ??
  (ways.includes("unclear") ? "unclear" : null);

const wordsOf = (text: string): ReadonlyArray<string> =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

const BROWSERS =
  /\b(?:safari|chrome|edge|firefox|brave|arc|opera|vivaldi)\b|^\s*(?:orion|dia|chatgpt atlas|comet|duckduckgo|zen(?: browser)?)\s*$/iu;

/** Whether an app is a browser by its name, so the title of its window is a page's. */
export const isBrowserName = (app: string): boolean => BROWSERS.test(app);

/** Under these, a menu lists other apps and what they offer. */
const LISTS_APPS =
  /^(?:open (?:with|in)|share|send(?: to)?|export to|services|quick actions|extensions|apple|start)$/u;
/** Blocked apps with an ordinary word for a name. Alone in an item, it still means the app. */
const ORDINARY_WORDS = "e?mail|emails|messages|signal|teams|bank|wallet|stripe";
const ORDINARY_APP = new RegExp(
  `^(?:(?:microsoft|apple|google|proton) )?(?:${ORDINARY_WORDS})` +
    "(?: (?:app|web|desktop|preview|beta|classic|admin|default))*$",
  "u",
);
/** Banks and mail apps named after an everyday word or a client: a file, a page or a menu may be too. */
const ORDINARY_NAMES =
  "wise|chase|chime|citi|fidelity|vanguard|gusto|kraken|spark|schwab|strongbox|postbox";
const ORDINARY_WORD = new RegExp(`^(?:${ORDINARY_WORDS})$`, "u");
/** Names of blocked apps that other apps use for menus of their own: Numbers > Settings. */
const ORDINARY_IN_MENUS = new RegExp(
  `^(?:settings|services|phone|warp|wave|${ORDINARY_NAMES})$`,
  "u",
);
/** A folder may well be called this too, so among files it is not surely the app: "Bank", "Ubuntu". */
const ORDINARY_FOR_FILES = new RegExp(
  `^(?:${ORDINARY_WORDS}|settings|services|phone|warp|wave|${ORDINARY_NAMES}|keeper|fish|kitty|hyper|tabby|rio|ubuntu|debian)` +
    "(?: (?:app|web|desktop|preview|beta|classic|admin|default|\\d+))*$",
  "u",
);
/** These say the rest of the item is where it goes: "Open in Warp Tab". */
const GOES_TO =
  /(?:^| )(?:open in|launch in|(?:open|share|send) with|(?:share|send|export) to|(?:share|send|forward)(?: .+)? (?:as|by)|via|using) (.+)$/u;
/** The word before a name that is where something goes: "Add to Wallet", "Run in Active Terminal". */
const BEFORE_AN_APP =
  /(?:^| )(?:in|into|to|from|with)(?: (?:a|an|the|my|new|active|integrated|external|microsoft|windows|apple|google))*$/u;
/** The word after a name that makes it an app's: "Terminal Here", "New Warp Tab". */
const AFTER_AN_APP = /^(?:here|at|window|tab|session|app|message|meeting|call|chat)$/u;
const OPENS = /^(?:open|launch|start(?! screen sharing$)|go to|switch to) /u;
const WRITES = /^(?:new|compose|write|create|send) /u;
/** "Email John", "Mail Card", "Show Mail": all but what an app has of its own, like "Mail Merge". */
const MAILS_IT =
  /^(?:e ?)?mail (?!(?:merge|signatures?|address(?:es)?|settings|view|format|templates?|fields?)(?: |$))|^(?:show|view|see|check|read|get|get new|check for) (?:e ?)?mails?$/u;
const LONGEST_NAME = 5;

/** Where these say it goes, for editors, whose names are ordinary words: "Open in Xcode". */
const OPENS_IN =
  /^(?:(?:open|launch|edit)(?: .+)? (?:in|with|using)|open(?! code$)|launch) (?:(?:a|the|my|new) )*(.+)$/u;
/** What a menu writes after an app's name: "Cursor (default)", "Xcode.app". */
const AFTER_A_NAME = /(?: (?:app|exe|default|here|window|tab|project|workspace))+$/u;

const isAppName = (text: string) => isWholeBlockedName(text) || ORDINARY_APP.test(text);

/** Whether a blocked app is named anywhere, in names of at least so many words. */
const namesBlockedApp = (words: ReadonlyArray<string>, shortest: number): boolean =>
  words.some((_, from) =>
    words.slice(from, from + LONGEST_NAME).some((_word, more) => {
      const name = words.slice(from, from + more + 1).join(" ");
      // Sharing a screen in a meeting is not the Mac's app for controlling another one.
      const isOwn = shortest > 1 && name === "screen sharing";
      return more + 1 >= shortest && !isOwn && isAppName(name);
    }),
  );

const itemLeadsToBlockedApp = (words: ReadonlyArray<string>, listsApps: boolean): boolean => {
  const text = words.join(" ");
  const opened = text.replace(OPENS, "");
  const written = text.replace(WRITES, "");
  const editor = OPENS_IN.exec(text)?.[1] ?? (listsApps ? text : "");
  const goesTo = GOES_TO.exec(text)?.[1]?.split(" ") ?? [];
  return (
    // No everyday item has these: "1Password", "WhatsApp", "Toggle Terminal".
    words.some((word) => BLOCKED_NAME_WORDS.has(word) && !ORDINARY_WORD.test(word)) ||
    namesBlockedApp(words, listsApps ? 1 : 2) ||
    namesBlockedApp(goesTo, 1) ||
    isEditorName(editor.replace(AFTER_A_NAME, "")) ||
    (isAppName(opened) && !(opened === text && ORDINARY_IN_MENUS.test(text))) ||
    (written !== text && ORDINARY_APP.test(written)) ||
    MAILS_IT.test(text) ||
    words.some((word, at) => {
      if (!isAppName(word) || /^(?:settings|services|phone)$/u.test(word)) return false;
      const before = words.slice(0, at).join(" ");
      return (
        AFTER_AN_APP.test(words[at + 1] ?? "") ||
        (BEFORE_AN_APP.test(before) && !ORDINARY_IN_MENUS.test(word))
      );
    })
  );
};

/** Windows marks an item's letter with "&", even inside a word. */
const readingsOf = (name: string): ReadonlyArray<ReadonlyArray<string>> => {
  const label = name.normalize("NFKC").replace(/\p{Cf}/gu, "");
  return [label.replaceAll("&", ""), label].map((text) =>
    wordsOf(text.replace(/\be-mail/giu, "email")),
  );
};

/** The kind of blocked app words that lead to one are about. */
const categoryIn = (words: ReadonlyArray<string>): BlockedCategory => {
  const names = words.flatMap((_, from) =>
    Array.from({ length: LONGEST_NAME }, (_none, more) =>
      words.slice(from, from + more + 1).join(" "),
    ),
  );
  const isPlain = (name: string) => ORDINARY_IN_MENUS.test(name);
  return (
    strictestCategory([
      blockedCategoryOfAppName(words.join(" ")),
      ...names.map((name) => (isPlain(name) ? null : blockedCategoryOfAppName(name))),
    ]) ??
    strictestCategory(names.map(blockedCategoryOfAppName)) ??
    "mail"
  );
};

/**
 * Whether a menu path leads to a blocked app: "Open With > Terminal", "Send via Slack", "New
 * Terminal at Folder". The owner is not asked about those. An item that only has such a word in it,
 * like "Mail Merge" or "Show Messages", is the front app's own. Where that cannot be told, it leads.
 */
export const blockedCategoryOfMenu = (
  path: ReadonlyArray<string>,
  app: string,
): BlockedCategory | null => {
  // The Start menu is a window of its own, with its own name.
  let listsApps = LISTS_APPS.test(placeOf(app));
  const found = path.map((item) => {
    // Windows may put the shortcut after a tab.
    const readings = readingsOf(item.split("\t")[0] ?? "");
    const leads = readings.find((words) => itemLeadsToBlockedApp(words, listsApps));
    listsApps ||= readings.some((words) => LISTS_APPS.test(words.join(" ")));
    return leads === undefined ? null : categoryIn(leads);
  });
  return strictestCategory(found);
};

const MENU = /^menu(?:_item)?$/u;
/** An element after all that hold it, the outermost first. */
const pathTo = (element: WayElement, screen: WayScreen): ReadonlyArray<WayElement> => {
  const path = [element];
  for (let at = element.parent; at !== undefined; at = path[0]?.parent) {
    const holder = screen.elements.find((entry) => entry.ref === at);
    if (holder === undefined || path.includes(holder)) break;
    path.unshift(holder);
  }
  return path;
};

/** Where only apps are: each name is one, and may say more, as in "Bank of America". */
const APP_SHELF = /^(?:dock|launchpad|taskbar|running applications|start(?: menu)?|pinned)$/u;
/** Where a file can be an app too, and what finds both by name. */
const FILE_LIST = new RegExp(
  "^(?:finder|spotlight|(?:windows |file )?explorer|search|search ?app|" +
    "(?:windows )?(?:start|search|shell)[\\w ]*host|" +
    "(?:raycast|alfred|launchbar)(?: \\d+)*|powertoys (?:run|powerlauncher)|flow launcher)$",
  "u",
);
/** Where most rows are folders and documents, which may have any name. */
const FILES = /^(?:finder|(?:windows |file )?explorer)$/u;
const APPS_FOLDER = /^(?:applications|utilities)$/u;
/** What the column for the kind of a file says of an app, or of what leads to one. */
const KIND_OF_APP = /^\s*(?:application|shortcut|alias)\s*$/iu;
/** What it says of a folder or a document: "File folder", "Microsoft Word document", "PNG File". */
const KIND_OF_CONTENT = new RegExp(
  "^\\s*(?:(?:kind|type): )?(?:" +
    "(?:(?!disk )[\\p{L}\\d.()-]+ ){0,4}(?:folder|document|worksheet|workbook|spreadsheet|presentation|image|picture|movie|video|audio)" +
    "|(?:zip|rar|7z|tar|gzip) archive|plain text" +
    "|(?:pdf|txt|csv|md|json|xml|rtf|png|jpe?g|gif|heic|webp|svg|mp3|mp4|m4a|mov|wav|zip|docx?|xlsx?|pptx?) file" +
    ")(?: \\(\\.\\w+\\))?\\s*$",
  "iu",
);
/** What the Windows taskbar puts after the name of an app or of its window. */
const TASKBAR_STATE = /(?: - \d+ unread)?(?: - \d+ running windows?)?(?: pinned)?$/iu;
/** What a file adds to the name of the app it is, or leads to: "Terminal.lnk", "cmd.exe - Shortcut". */
const APP_FILE = /(?:\.(?:app|exe|lnk)| - shortcut(?: \(\d+\))?)+$/iu;
/** A blocked app whose name is no everyday word, and nothing else: "Slack", "Windows PowerShell". */
const OTHER_APP = new RegExp(
  "^(?:(?:microsoft|apple|google|proton|windows|mozilla) )?" +
    `(?:${[...BLOCKED_NAME_WORDS].filter((word) => !ORDINARY_WORD.test(word)).join("|")})` +
    "(?: (?:app|web|desktop|preview|beta|classic|new|business|access|ise|x\\d+|\\d+))*$",
  "u",
);

/** A place where apps may be. Windows may name it by its program: "explorer.exe". */
const placeOf = (name: string): string => wordsOf(name.trim().replace(/\.exe$/iu, "")).join(" ");
const isUnder = (kind: RegExp, path: ReadonlyArray<WayElement>, screen: WayScreen): boolean =>
  [screen.app, ...path.slice(0, -1).map((holder) => holder.name)].some((name) =>
    kind.test(placeOf(name)),
  );
/** Whether a row among files is an app: by its ending, by its kind, or by the folder it is in. */
const isAppFile = (path: ReadonlyArray<WayElement>, screen: WayScreen): boolean => {
  const row = path.findLast(({ role }) => /^(?:row|list_item)$/u.test(role)) ?? path.at(-1);
  const folders = path.slice(0, path.indexOf(row!)).map(({ name }) => name);
  if (
    [...(screen.title ?? "").split(" - "), ...folders].some((name) =>
      APPS_FOLDER.test(placeOf(name)),
    )
  ) {
    return true;
  }
  return screen.elements.some(
    (element) =>
      [element.name, element.value ?? ""].some(
        (text) => APP_FILE.test(text.trim()) || KIND_OF_APP.test(text),
      ) && pathTo(element, screen).includes(row!),
  );
};
/** Whether the name is that of the content. Among files, so is what is neither that nor a button. */
const isNamedAfterContent = (path: ReadonlyArray<WayElement>, screen: WayScreen): boolean => {
  const role = path.findLast(
    (part) => BUTTONS.test(part.role) || NAMED_AFTER_CONTENT.test(part.role),
  )?.role;
  return role === undefined ? FILES.test(placeOf(screen.app)) : NAMED_AFTER_CONTENT.test(role);
};
const isRow = ({ role }: WayElement) => /^(?:row|list_item)$/u.test(role);
/** The file that a part of a list of files belongs to: its row, or its icon where there are none. */
const fileOf = (path: ReadonlyArray<WayElement>): WayElement | undefined =>
  path.findLast(isRow) ?? path.findLast(({ role }) => role === "image") ?? path.at(-1);
/** Whether this is a file or a part of one, and not a tab, a button or a label of the window. */
const isAmongFiles = (path: ReadonlyArray<WayElement>, screen: WayScreen): boolean =>
  FILES.test(placeOf(screen.app)) &&
  !path.some(({ role }) => BUTTONS.test(role) || MENU.test(role)) &&
  path.some((part) => isRow(part) || /^(?:cell|image)$/u.test(part.role) || part.selected === true);
const listsApps = (path: ReadonlyArray<WayElement>, screen: WayScreen): boolean =>
  isUnder(APP_SHELF, path, screen) ||
  isUnder(LISTS_APPS, path, screen) ||
  // Explorer has the taskbar too, where a button is an app.
  (FILE_LIST.test(placeOf(screen.app)) &&
    (!FILES.test(placeOf(screen.app)) ||
      !isNamedAfterContent(path, screen) ||
      isAppFile(path, screen)));

/** These do what they are called when they are pressed. */
const BUTTONS = /^(?:button|link|tab|checkbox|radio)$/u;
/** These have the name of what is in them: a cell "Email", a folder "Bank", a sheet "Teams". */
const NAMED_AFTER_CONTENT = /^(?:cell|row|list_item|tab)$/u;
const FIELDS = /^text_(?:field|area)$/u;
/** Pressing one puts the cursor there. */
const isField = ({ role, actions }: WayElement) =>
  FIELDS.test(role) || (role === "combo_box" && actions.includes("set_text"));

/** A shortcut some apps put after a name: "Terminal (Ctrl+`)". */
const SHORTCUT = /\s*[([](?=[^)\]]*(?:\b(?:ctrl|cmd|alt|shift|win)\b|[⌃⌘⌥⇧]))[^)\]]*[)\]]\s*$/iu;
/** What a page puts after a button's name for people who cannot see where it leads. */
const NEW_TAB = /(?: opens?)?(?: in)? (?:a )?new (?:tab|window)$/u;
const FOR_WHAT =
  /(?: (?:now|instead|here)| to (?:continue|view|reply|see|read|join|chat|finish|verify)(?: .+)?)$/u;
const FOR_A_COMPUTER = /(?: for (?:mac|macos|windows|desktop))$/u;
const labelOf = (words: ReadonlyArray<string>) =>
  words.join(" ").replace(NEW_TAB, "").replace(FOR_WHAT, "").replace(FOR_A_COMPUTER, "");

const ARTICLES = "(?:(?:the|a|an|your|my|our) )*";
/** "Open in Slack", "Continue in the WhatsApp app". Signing in "with Slack" stays on the page. */
const OPENS_THERE = new RegExp(
  "^(?:(?:open|launch|run|edit|view|show|reveal)(?: .+)? (?:in|on|with|using|via)" +
    "|(?:continue|start|use|join|switch|go)(?: .+)? (?:in|on|to)" +
    "|(?:chat|message|call|text|talk|contact|write)(?: (?:us|me|now|support|sales|to us|with us))* (?:in|on|with|via|using|through)" +
    `|(?:send|share|forward|export|copy)(?: .+)? (?:in|on|to|with|via|using|through|by|as)) ${ARTICLES}(.+)$`,
  "u",
);
/** "Open Slack", "Launch the WhatsApp app". */
const OPENS_IT = new RegExp(
  `^(?:(open|start|go to|switch to|continue to)|launch) ${ARTICLES}(.+)$`,
  "u",
);
const IS_AN_APP = / (?:desktop )?app$/u;
/** A site for managing servers has these too. */
const ORDINARY_ON_PAGES = /^(?:control panel|task manager|screen sharing|activity monitor)$/u;
/** Showing the terminal inside an editor: "Toggle Terminal", "New Integrated Terminal". */
const SHOWS_TERMINAL =
  /^(?:toggle|show|open|new|create|focus|start|split|view|launch|maximize|restart|move)(?: (?:new|integrated|the|a|active))* terminals?(?: (?:panel|window|tab|pane|view|here|session|editor|instance|\d+))*$/u;

/** Whether this is a blocked app's name and could be nothing else. */
const isOnlyAnApp = (name: string) =>
  OTHER_APP.test(name) || (name.includes(" ") && isWholeBlockedName(name));

/** What a button says it opens, when that is a blocked app. An everyday word may be the page's own. */
const wayOfLabel = (words: ReadonlyArray<string>, isInPage: boolean): Way => {
  const text = labelOf(words);
  const isOfPage = (name: string) => isInPage && ORDINARY_ON_PAGES.test(name);
  const there = OPENS_THERE.exec(text)?.[1];
  if (there !== undefined && !isOfPage(there)) {
    const isOpening = /^(?:open|launch|edit|run|continue|view|join) /u.test(text);
    const isEditor =
      !/^(?:view|join) /u.test(text) && isEditorName(there.replace(AFTER_A_NAME, ""));
    const isApp =
      isOnlyAnApp(there) ||
      (isOpening && isEditor) ||
      (ORDINARY_APP.test(there) && IS_AN_APP.test(there)) ||
      // "Send by mail" may well be on paper.
      (isOpening && /^(?:mail|teams|microsoft teams)$/u.test(there));
    if (isApp) return categoryIn(wordsOf(there));
    if (isOpening && ORDINARY_APP.test(there)) return "unclear";
  }
  const [, isGentle, opened] = OPENS_IT.exec(text) ?? [];
  if (opened !== undefined) {
    const isOrdinary = ORDINARY_APP.test(opened) && isGentle !== undefined;
    const isApp = isOnlyAnApp(opened) || ORDINARY_APP.test(opened);
    if (isApp && !isOfPage(opened) && (!isOrdinary || IS_AN_APP.test(opened))) {
      return categoryIn(wordsOf(opened));
    }
    if (!isInPage && isEditorName(opened.replace(AFTER_A_NAME, "")) && opened !== "code") {
      return "terminal";
    }
  }
  return !isInPage && SHOWS_TERMINAL.test(text) ? "terminal" : null;
};

/** The first of these readings of a name that is a blocked app's and nothing more. */
const categoryOfName = (
  element: WayElement,
  isListed: boolean,
  isOnShelf: boolean,
  isMeant: (said: string) => boolean = () => true,
): BlockedCategory | null => {
  // The name of a file may be what a field in its row holds.
  for (const text of [element.name, isListed ? (element.value ?? "") : ""]) {
    const name = text.trim().replace(SHORTCUT, "").replace(TASKBAR_STATE, "").replace(APP_FILE, "");
    const parts = isOnShelf ? name.split(" - ") : [];
    // The app comes last, after the name of its window, which may well have a word like "bank".
    const last = blockedCategoryOfAppName(parts.at(-1) ?? "");
    if (last !== null) return last;
    const app = [name, ...parts].flatMap(readingsOf).find((words) => {
      const said = words.join(" ");
      if (!isMeant(said)) return false;
      if (ORDINARY_IN_MENUS.test(said)) return isListed;
      return isAppName(said) || OTHER_APP.test(said);
    });
    if (app) return categoryIn(app);
  }
  return null;
};

/** The parts of the file that this is, or is a part of. */
const partsOfFile = (element: WayElement, screen: WayScreen): ReadonlyArray<WayElement> => {
  const file = fileOf(pathTo(element, screen));
  // An element that was read again is another object with the same ref.
  return screen.elements.filter((part) => fileOf(pathTo(part, screen))?.ref === file?.ref);
};
/**
 * Where a file leads that nothing says is an app. Finder and Explorer hide the ending of one, so a
 * name that can only be an app's is one, unless its kind says otherwise. An everyday word may be a
 * folder's as well: selecting it is harmless, and before it is opened the owner is asked.
 */
const wayOfFile = (element: WayElement, screen: WayScreen, opens: boolean): Way => {
  const parts = partsOfFile(element, screen);
  const named = parts.includes(element) ? parts : [element, ...parts];
  const categoryWhere = (isMeant?: (said: string) => boolean) =>
    strictestWay(named.map((part) => categoryOfName(part, true, false, isMeant)));
  if (categoryWhere() === null) return null;
  if (
    named.some(
      ({ role, name, value }) =>
        // A picture says what it shows, not what the file is.
        role !== "image" && [name, value ?? ""].some((text) => KIND_OF_CONTENT.test(text)),
    )
  ) {
    return null;
  }
  return categoryWhere((said) => !ORDINARY_FOR_FILES.test(said)) ?? (opens ? "unclear" : null);
};

/** What the file is called that this is a part of, where its name could be a blocked app's. */
export const nameOfFile = (element: WayElement, screen: WayScreen): string | undefined => {
  if (!isAmongFiles(pathTo(element, screen), screen)) return undefined;
  const part = partsOfFile(element, screen).find(
    (one) => categoryOfName(one, true, false) !== null,
  );
  return part && (part.name || part.value);
};

/** Where in a browser an element is. Null when a holder, or the page, is not on the list. */
const isInPageOf = (path: ReadonlyArray<WayElement>, screen: WayScreen): boolean | null => {
  if (path.some(({ role }) => role === "web_area")) return true;
  const [outermost] = path;
  const isWhole =
    outermost?.parent === undefined && screen.elements.some(({ role }) => role === "web_area");
  // A window that is listed holds all of its parts, so one that nothing holds was not read well.
  const isLoose =
    path.length === 1 &&
    outermost?.role !== "window" &&
    screen.elements.some(({ role }) => role === "window");
  return isWhole && !isLoose ? false : null;
};

/** A place for sending what is open to another app. */
const SHARES = /^(?:open (?:with|in)|share|send(?: to)?|export to)$/u;

/**
 * A button by its name: "Mail" on a share sheet, a "Gmail" bookmark, "Open in Slack". In a web page
 * a name alone is the site's own part. The name of a row, a cell or a tab, and that of an app's
 * button for its own settings, count only where apps are listed.
 */
const wayOfName = (element: WayElement, screen: WayScreen, opens: boolean): Way => {
  const path = pathTo(element, screen);
  const isListed = listsApps(path, screen);
  if (!isListed && isAmongFiles(path, screen)) return wayOfFile(element, screen, opens);
  if (isField(element) && !isListed) return null;
  const readings = readingsOf(element.name.replace(SHORTCUT, ""));
  const isButton = path.some(({ role }) => BUTTONS.test(role));
  const labels = (isInPage: boolean) =>
    isButton ? readings.map((words) => wayOfLabel(words, isInPage)) : [];
  const onPage = () => strictestWay(labels(true));
  const outside = () =>
    strictestWay([
      !isListed && isNamedAfterContent(path, screen)
        ? null
        : categoryOfName(element, isListed, isUnder(APP_SHELF, path, screen)),
      ...labels(false),
      isUnder(SHARES, path, screen) && readings.some((words) => itemLeadsToBlockedApp(words, true))
        ? categoryIn(readings[0] ?? [])
        : null,
    ]);
  const isBrowser =
    screen.isBrowser === true || BROWSERS.test(screen.app) || typeof screen.address === "string";
  if (!isBrowser) return outside();
  const isInPage = isInPageOf(path, screen);
  if (isInPage === true) return onPage();
  if (isInPage === false || isListed) return outside();
  // Nothing says which part of the browser this is, so the owner is asked about the difference.
  return onPage() ?? (outside() === null ? null : "unclear");
};

/** The rule for menus, for a menu item on the screen, read with the menus it is in. */
const wayOfMenuItem = (element: WayElement, screen: WayScreen): BlockedCategory | null =>
  blockedCategoryOfMenu(
    pathTo(element, screen)
      // A group or a page may be called "Messages". What it holds does not lead there.
      .filter((entry) => MENU.test(entry.role) || LISTS_APPS.test(wordsOf(entry.name).join(" ")))
      .map((entry) => entry.name),
    screen.app,
  );

/** Where the link that this is, or is a part of, leaves the browser for. */
const wayOfLink = (element: WayElement, screen: WayScreen): Way => {
  const link = pathTo(element, screen).findLast(({ role }) => role === "link");
  const scheme = link?.linkScheme?.toLowerCase();
  if (scheme === undefined || STAYS_IN_BROWSER.has(scheme)) return null;
  return blockedCategoryOfScheme(scheme) ?? "unclear";
};

/** Where pressing an element leads. `opens`: the press opens a file, and does not only select it. */
export const wayOfElement = (element: WayElement, screen: WayScreen, opens = false): Way =>
  strictestWay(
    [
      wayOfLink(element, screen),
      MENU.test(element.role) ? wayOfMenuItem(element, screen) : wayOfName(element, screen, opens),
    ].filter((way) => !(way === "terminal" && screen.allowTerminals)),
  );

/**
 * Where a click leads when this lies under the pointer. A label of nothing is only text.
 * `opens`: a double click, which opens a file.
 */
export const wayOfClick = (element: WayElement, screen: WayScreen, opens = false): Way => {
  const path = pathTo(element, screen);
  const isLabel =
    /^(?:text|image|heading|group|toolbar|window|web_area|other)$/u.test(element.role) &&
    !element.actions.includes("press") &&
    !path.some(({ role }) => BUTTONS.test(role) || MENU.test(role)) &&
    !isAmongFiles(path, screen) &&
    !listsApps(path, screen);
  return isLabel ? null : wayOfElement(element, screen, opens);
};

/** The list that a part of one is in, or what else holds it. */
const listOf = (path: ReadonlyArray<WayElement>) =>
  path.findLast(({ role }) => !/^(?:row|list_item|cell|image|text|text_field)$/u.test(role));

/**
 * What is chosen, and where files are listed also the parts of its row. The list of folders at the
 * side has a chosen row of its own, which counts only when nothing is chosen where the keyboard is.
 */
export const chosenIn = <Element extends WayElement>(
  screen: WayScreen & { readonly elements: ReadonlyArray<Element> },
): ReadonlyArray<Element> => {
  const elements: ReadonlyArray<Element> = screen.elements;
  const chosen = elements.filter(({ focused, selected }) => focused || selected === true);
  if (!FILE_LIST.test(placeOf(screen.app))) return chosen;
  const all = elements.filter((element) => {
    if (chosen.includes(element)) return true;
    const row = pathTo(element, screen).findLast(isRow);
    return row !== undefined && chosen.some((one) => one === row);
  });
  const focused = elements.findLast((element) => element.focused);
  if (focused === undefined) return all;
  const keyboard = pathTo(focused, screen);
  const isFile = (element: Element) => {
    const path = pathTo(element, screen);
    return isAmongFiles(path, screen) && !listsApps(path, screen);
  };
  const isBeside = (element: Element) => {
    const path = pathTo(element, screen);
    return !path.includes(focused) && listOf(path) !== listOf(keyboard);
  };
  const files = all.filter(isFile);
  return files.every(isBeside)
    ? all
    : all.filter((element) => !files.includes(element) || !isBeside(element));
};

/** Where Enter leads, or Space, which opens no file. In a field for an "Email" it stays there. */
export const wayOfEnter = (screen: WayScreen, opens = true): Way => {
  // Then it ends a search, or gives a file its name.
  const isTyping = screen.elements.some((element) => element.focused && isField(element));
  return strictestWay(
    chosenIn(screen).map((element) => {
      const path = pathTo(element, screen);
      const isListed = listsApps(path, screen);
      if (!isListed && isAmongFiles(path, screen)) {
        return isTyping ? null : wayOfElement(element, screen, opens);
      }
      const isOwnPart =
        !MENU.test(element.role) && (!element.focused || isField(element)) && !isListed;
      return isOwnPart ? null : wayOfElement(element, screen);
    }),
  );
};

const IN_A_LIST = /^(?:row|cell|list_item|image|text|text_field)$/u;
/** Where opening the selected file leads. With nothing selected on a list cut short, nobody knows. */
export const wayOfOpening = (screen: WayScreen): Way => {
  const chosen = chosenIn(screen).filter(({ role }) => IN_A_LIST.test(role));
  // The list at the side has a chosen row of its own, without the keyboard.
  const isSeen = chosen.some((element) => pathTo(element, screen).some(({ focused }) => focused));
  return (
    strictestWay(chosen.map((element) => wayOfElement(element, screen, true))) ??
    (screen.truncated && !isSeen ? "unclear" : null)
  );
};

/** The keys of an access key, in order: "Alt, H, FS" is Alt, then H, then F and S. */
const accessKeysOf = ({ accessKey }: WayElement): ReadonlyArray<string> => {
  const keys = (accessKey ?? "")
    .toLowerCase()
    .split(/[\s,+]+/u)
    .filter(Boolean);
  return keys.includes("ctrl") ? [] : keys.filter((key) => key !== "alt" && key !== "shift");
};

/** Where a letter chooses a row or is text, and so presses no button. */
const TAKES_LETTERS = /^(?:text_field|text_area|combo_box|list|list_item|row|cell|web_area)$/u;

export interface LetterPress<Element> {
  /** What has one of these letters. */
  readonly pressed: ReadonlyArray<Element>;
  /** What could be meant where it is not known what takes the letter, or which letter is whose. */
  readonly possible: ReadonlyArray<Element>;
  /** Nobody can tell what they press, so the owner decides. */
  readonly isUnclear: boolean;
}

/** The letter that chooses a menu item that has none of its own. */
const firstLetterOf = ({ name }: WayElement): string | undefined =>
  /[\p{L}\p{N}]/u.exec(name.normalize("NFKC"))?.[0].toLowerCase();

/**
 * What letters press on Windows, where an app with a menu or its key tips open takes them as presses.
 * An open menu takes them all, and only an item of it that is known to have the letter settles which
 * one is meant. Elsewhere a lone letter may be a button's, and any item of an open menu may be meant.
 * `isTyping`: the keyboard is in a field.
 */
export const pressedByLetters = <Element extends WayElement>(
  { letters, alt }: { readonly letters: ReadonlyArray<string>; readonly alt: boolean },
  screen: WayScreen & { readonly elements: ReadonlyArray<Element> },
  isTyping: boolean,
): LetterPress<Element> => {
  if (!screen.isWindows || letters.length === 0) {
    return { pressed: [], possible: [], isUnclear: false };
  }
  const elements: ReadonlyArray<Element> = screen.elements;
  const typed = letters.map((letter) => letter.toLowerCase());
  const [letter = ""] = typed;
  const isLone = typed.length === 1;
  const { items, isOpen, open, last } = menusShown(elements);
  // A label's letter goes to the field beside it.
  const keyed = elements.filter((element) => element.role !== "text" && !isField(element));
  if (screen.menuMode === true || screen.keyTips === true) {
    const lastKeyOf = (element: Element) => accessKeysOf(element).at(-1) ?? "";
    const having = keyed.filter((element) => lastKeyOf(element).endsWith(letter));
    const isMenu = isOpen || screen.keyTips !== true;
    const isInMenu = (element: Element) =>
      open.includes(element) ||
      (!MENU.test(element.role) && pathTo(element, screen).some(({ role }) => role === "menu"));
    const pressed = isMenu
      ? keyed.filter(
          (element) =>
            (having.includes(element) ||
              (lastKeyOf(element) === "" && firstLetterOf(element) === letter)) &&
            isInMenu(element),
        )
      : having;
    // The first letter of two only leaves fewer to choose from.
    const isKnown = (isMenu ? last : keyed).some((element) => {
      const key = lastKeyOf(element);
      return key.startsWith(letter) || key.endsWith(letter);
    });
    const isSure = isKnown && isLone && !screen.truncated;
    return { pressed, possible: isSure ? [] : [...items, ...having], isUnclear: !isSure };
  }
  const focused = elements.findLast((element) => element.focused);
  const goesToButtons =
    alt ||
    // A word is text, whatever buttons have its letters.
    (isLone &&
      typeof screen.address !== "string" &&
      (focused === undefined ||
        !pathTo(focused, screen).some(({ role }) => TAKES_LETTERS.test(role))));
  const pressed = goesToButtons
    ? keyed.filter((element) => {
        const [key, ...more] = accessKeysOf(element);
        return key !== undefined && more.length === 0 && typed.includes(key);
      })
    : [];
  // Key tips may be showing without anyone having said so. Then the last key of several presses.
  const tips =
    goesToButtons && !alt && screen.keyTips === undefined
      ? keyed.filter((element) => {
          const keys = accessKeysOf(element);
          return keys.length > 1 && keys.at(-1)?.endsWith(letter);
        })
      : [];
  const inMenus = isOpen || alt || !isTyping ? items : [];
  return { pressed, possible: [...inMenus, ...tips], isUnclear: false };
};
