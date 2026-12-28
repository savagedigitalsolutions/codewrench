import { isEditorName } from "@t3tools/shared/blockedApps";

import {
  answerWithoutModel,
  checkPlannerAction,
  isBlockedApp,
  OFF_LIMITS,
  type PlannerAction,
  type PlannerCheck,
  type PlannerCheckContext,
  type PlannerElement,
  type PlannerScreen,
} from "./ComputerPlannerActions.ts";
import {
  isCalled,
  isPartOfName,
  isProgramMisspelled,
  isProgramNamed,
  programsBeginning,
  programsCalled,
  programsLike,
  programsSpelledLike,
  withoutName,
} from "./ComputerPlannerPrograms.ts";
import type { PlannerInput } from "./ComputerPlannerPrompt.ts";
import {
  afterOpening,
  bodyOf,
  plain,
  readAppName,
  readOpening,
  readUsualCommand,
  type UsualCommand,
} from "./SpokenRequest.ts";

/**
 * What the computer knows for certain, so the model need not guess it: which programs are installed,
 * what is in the menu, where the home folder is and which keys a usual command has. Code answers a
 * request that is wholly one of those, and corrects an answer that names something that is not there.
 * Nothing here allows anything: `checkPlannerAction` has the last word on every action.
 */

const ask = (say: string): PlannerAction => ({ action: "ask", say });
const listed = (names: ReadonlyArray<string>) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
/** More names than this are too many to say aloud. */
const MOST_NAMES = 4;

const PRESSED = /^(?:(?:\w+_)?button|link|tab|row|list_item|cell|menu_item|radio|checkbox|image)$/u;
const isPressed = ({ role }: PlannerElement) => PRESSED.test(role);

/** Every program that is there: those installed, and those that are open now. */
const programsOf = ({ facts, screen }: PlannerInput): ReadonlyArray<string> | null =>
  facts?.installed === undefined
    ? null
    : [
        ...new Set([...facts.installed, screen.app, ...screen.windows.map(({ app }) => app)]),
      ].filter((name) => name.trim() !== "");

/** Something else on the screen has the name, or a longer one with it in: "News & Events". */
const isOnScreen = (said: string, screen: PlannerScreen): boolean => {
  const hasIt = (name: string) => isCalled(name, said) || isPartOfName(name, said);
  return (
    screen.elements.some((element) => isPressed(element) && hasIt(element.name)) ||
    screen.windows.some(
      ({ app, title }) => hasIt(title) && programsCalled(said, [app], screen.os).length === 0,
    )
  );
};

/** "Go to news" is about the page there. "Go to the News app" is not. */
const isAboutPage = (body: string, { app, elements }: PlannerScreen): boolean =>
  /^(?:go|jump)\b/u.test(body) &&
  (BROWSERS.test(app) || elements.some(({ role }) => role === "web_area"));

/**
 * The programs the owner may be asking for, for the model to choose from. A name that a control on
 * the screen has as well is left out, because the control is what they are looking at.
 */
export const similarPrograms = (
  input: PlannerInput,
): ReadonlyArray<{ readonly name: string; readonly isBlocked: boolean }> => {
  const said = afterOpening(input.request);
  const installed = programsOf(input);
  if (said === null || installed === null) return [];
  const { app, elements } = input.screen;
  const controls = elements.filter(isPressed);
  // With a row "Editor" there, "open Editor" says nothing about Script Editor.
  const rest = controls.reduce((left, { name }) => withoutName(left, name), said);
  return programsLike(said, installed)
    .filter(
      (name) =>
        name !== app &&
        programsLike(rest, [name]).length > 0 &&
        !controls.some((control) => isCalled(control.name, name)),
    )
    .map((name) => ({ name, isBlocked: isBlockedApp(name) }));
};

const openedByName = (body: string, input: PlannerInput): PlannerAction | null => {
  const installed = programsOf(input);
  if (installed === null) return null;
  const { screen } = input;
  const opening = readOpening(body);
  const { name, isCalledApp, article } = readAppName(
    (opening?.what ?? body).replace(/ program$/u, " app"),
  );
  const found = programsCalled(name, installed, screen.os);
  if (!isCalledApp && (isAboutPage(body, screen) || isOnScreen(name, screen))) return null;
  // "The photos" and "the notes" are things to look at, unlike "the calculator".
  if (!isCalledApp && article && /^\p{L}+s$/u.test(name)) return null;

  const [only] = found;
  if (only !== undefined) {
    if (found.length > MOST_NAMES) return null;
    if (found.length > 1) return ask(`Which one: ${listed(found)}?`);
    if (isBlockedApp(only)) return ask(OFF_LIMITS);
    const isInFront = programsCalled(name, [screen.app], screen.os).length > 0;
    return isInFront && screen.elements.length > 0
      ? { action: "done" }
      : { action: "launch_app", app: only };
  }
  if (opening === null) return null;
  // "The mail from Anna" and "the terminal 4 map" only have such a name in them.
  if (!name.includes(" ") && isBlockedApp(name)) return ask(OFF_LIMITS);
  const several = article ? [] : programsBeginning(name, installed);
  return several.length > 1 && several.length <= MOST_NAMES
    ? ask(`Which one: ${listed(several)}?`)
    : null;
};

const BROWSERS =
  /\b(?:safari|chrome|chromium|edge|firefox|brave|arc|opera|vivaldi)\b|^(?:orion|dia|comet|zen|duckduckgo)(?: browser)?$/iu;
const FILES = /^(?:finder|file explorer|windows explorer)$/iu;
const OFFICE = /^(?:microsoft )?(?:word|excel|powerpoint|outlook|onenote)$/iu;
/** Their own keys for zoom, windows, find and redo differ from one to the next. */
const STUDIOS =
  /^(?:adobe )?(?:photoshop|illustrator|indesign|lightroom|premiere|after effects|audition|animate)\b|\b(?:davinci resolve|final cut|logic pro|blender|figma|affinity|autocad|pro tools|ableton)\b/iu;
/** Keys go to another computer there, or to a program in which letters are commands. */
const OTHER_KEYS =
  /\b(?:remote desktop|remote play|screen sharing|windows app|teamviewer|anydesk|rustdesk|splashtop|parsec|moonlight|parallels|vmware|virtualbox|virtual machine|hyper-v|utm|citrix|(?:no)?vnc|emacs|g?vim|macvim|neovide|neovim|terminal|console|jupyter\w*|(?:cloud|power)?shell|bash|zsh|ssh|tmux|w?e?tty|ttyd|xterm\w*|code[- ]server|vs ?code|github\.dev|codespaces?|codesandbox|stackblitz|gitpod|cloud9|colab|rstudio|repl\.?it|portainer|proxmox|guacamole)\b/iu;

const isWithOtherKeys = ({ app, title, address, elements }: PlannerScreen): boolean =>
  isEditorName(app) ||
  [app, title, address ?? "", ...elements.flatMap((its) => (its.focused ? [its.name] : []))].some(
    (name) => OTHER_KEYS.test(name),
  );

/** What Windows itself shows: the desktop, the taskbar and what opens from it. */
const WINDOWS_ITSELF =
  /^(?:|program manager|desktop|taskbar|system tray|start(?: menu)?|search|cortana|widgets|task (?:view|switching)|action cent(?:er|re)|notification cent(?:er|re)|quick settings|lock ?app|(?:start ?menu|shell) ?experience ?host|windows shell experience host|search ?(?:app|host|ui)|shell ?host|text ?input ?host)$/iu;

/** The Windows desktop and its file windows can have the same name, and alt+f4 there shuts down. */
const isDesktop = ({ os, app, title }: PlannerScreen): boolean => {
  if (os !== "windows") return false;
  const name = app.trim().replace(/\.exe$/iu, "");
  return (
    WINDOWS_ITSELF.test(name) ||
    /^(?:windows )?explorer$/iu.test(name) ||
    (FILES.test(name) && WINDOWS_ITSELF.test(title.trim()))
  );
};

type Place = "any" | "browser" | "browser_or_files" | "not_browser" | "not_studio";
/** The shortcut of each command, and where it has that meaning. */
const KEYS: Readonly<
  Record<
    Exclude<UsualCommand, "close" | "close_window">,
    { readonly macos: string | null; readonly windows: string | null; readonly where: Place }
  >
> = {
  quit: { macos: "cmd+q", windows: "alt+f4", where: "any" },
  close_tab: { macos: "cmd+w", windows: "ctrl+w", where: "browser_or_files" },
  new_tab: { macos: "cmd+t", windows: "ctrl+t", where: "browser_or_files" },
  new_window: { macos: "cmd+n", windows: "ctrl+n", where: "browser_or_files" },
  reopen_tab: { macos: "cmd+shift+t", windows: "ctrl+shift+t", where: "browser" },
  print: { macos: "cmd+p", windows: "ctrl+p", where: "any" },
  find: { macos: "cmd+f", windows: "ctrl+f", where: "not_studio" },
  // In a browser it would keep a copy of the page, which hardly anybody means.
  save: { macos: "cmd+s", windows: "ctrl+s", where: "not_browser" },
  undo: { macos: "cmd+z", windows: "ctrl+z", where: "any" },
  redo: { macos: "cmd+shift+z", windows: "ctrl+y", where: "not_studio" },
  copy: { macos: "cmd+c", windows: "ctrl+c", where: "any" },
  paste: { macos: "cmd+v", windows: "ctrl+v", where: "any" },
  select_all: { macos: "cmd+a", windows: "ctrl+a", where: "any" },
  reload: { macos: "cmd+r", windows: "ctrl+r", where: "browser" },
  back: { macos: "cmd+[", windows: "alt+left", where: "browser_or_files" },
  forward: { macos: "cmd+]", windows: "alt+right", where: "browser_or_files" },
  zoom_in: { macos: "cmd+=", windows: "ctrl+=", where: "browser" },
  zoom_out: { macos: "cmd+-", windows: "ctrl+-", where: "browser" },
  zoom_reset: { macos: "cmd+0", windows: "ctrl+0", where: "browser" },
  full_screen: { macos: "ctrl+cmd+f", windows: "f11", where: "any" },
  // On Windows it needs the Windows key, which is not pressed for anybody.
  minimise: { macos: "cmd+m", windows: null, where: "not_studio" },
};

const isIn = (place: Place, app: string): boolean => {
  if (place === "browser") return BROWSERS.test(app);
  if (place === "browser_or_files") return BROWSERS.test(app) || FILES.test(app);
  if (place === "not_browser") return !BROWSERS.test(app);
  return place === "any" || !STUDIOS.test(app);
};

const keysOf = (command: UsualCommand, screen: PlannerScreen): string | null => {
  const { os, app } = screen;
  const isBrowser = BROWSERS.test(app);
  if (command === "close") return null;
  if ((command === "quit" || command === "close_window") && isDesktop(screen)) return null;
  if (command === "close_window") {
    if (os === "windows") return FILES.test(app) ? "ctrl+w" : "alt+f4";
    return isBrowser ? "cmd+shift+w" : "cmd+w";
  }
  if (command === "redo" && os === "macos" && OFFICE.test(app)) return "cmd+y";
  if (command === "full_screen" && os === "windows" && !isBrowser) return null;
  const { where, [os]: keys } = KEYS[command];
  return isIn(where, app) ? keys : null;
};

/** What a control with this meaning would be called. */
const SAID_AS: Readonly<Record<UsualCommand, RegExp>> = {
  quit: /^(?:quit|exit)\b/iu,
  close: /^(?:close|dismiss)\b/iu,
  close_tab: /^close (?:this |the )?tab\b/iu,
  close_window: /^close (?:this |the )?window\b/iu,
  new_tab: /^(?:new|add|open new) tab\b/iu,
  new_window: /^new window\b/iu,
  reopen_tab: /^(?:reopen|restore)\b/iu,
  print: /^print\b/iu,
  find: /^(?:find|search)\b/iu,
  save: /^save\b/iu,
  undo: /^undo\b/iu,
  redo: /^redo\b/iu,
  copy: /^copy\b/iu,
  paste: /^paste\b/iu,
  select_all: /^select all\b/iu,
  reload: /^(?:reload|refresh)\b/iu,
  back: /^(?:go )?back\b/iu,
  forward: /^(?:go )?forward\b/iu,
  zoom_in: /^zoom in\b/iu,
  zoom_out: /^zoom out\b/iu,
  zoom_reset: /^(?:reset zoom|actual size)\b/iu,
  full_screen: /full ?screen/iu,
  minimise: /^minimi[sz]e\b/iu,
};

const inPage = (element: PlannerElement, byRef: ReadonlyMap<string, PlannerElement>): boolean => {
  const seen = new Set<string>();
  let at: PlannerElement | undefined = element;
  while (at !== undefined && !seen.has(at.ref)) {
    if (at.role === "web_area") return true;
    seen.add(at.ref);
    at = at.parent === undefined ? undefined : byRef.get(at.parent);
  }
  return false;
};

/**
 * A control that says the same thing. The browser's own Back button does what the shortcut does; a
 * page's "Back", and one in a dialog or another app, may well do something else.
 */
const hasControlFor = (command: UsualCommand, screen: PlannerScreen): boolean => {
  const byRef = new Map(screen.elements.map((element) => [element.ref, element]));
  const isBrowser = BROWSERS.test(screen.app);
  const isKnownToolbar = isBrowser && screen.elements.some(({ role }) => role === "web_area");
  return screen.elements.some(
    (element) =>
      isPressed(element) &&
      SAID_AS[command].test(element.name.trim()) &&
      (!isKnownToolbar || inPage(element, byRef)),
  );
};

/** An open dialog or menu has the keyboard, so keys would not reach what lies under it. */
const isCovered = (screen: PlannerScreen): boolean =>
  screen.menuMode === true ||
  screen.elements.some(
    ({ role, name }) => /^(?:dialog|sheet|alert)$/u.test(role) || /^cancel$/iu.test(name.trim()),
  );

const NEEDS_A_FIELD = new Set<UsualCommand>(["paste"]);

const shortcutFor = (body: string, { screen }: PlannerInput): PlannerAction | null => {
  const read = readUsualCommand(body) ?? leavesFrontApp(body, screen);
  if (read === null) return null;
  const { command, points } = read;
  if (isWithOtherKeys(screen)) return null;
  if (isCovered(screen) || hasControlFor(command, screen)) return null;
  const typesIn = screen.elements.some(
    ({ focused, role }) => focused && /^(?:text_field|text_area|combo_box|web_area)$/u.test(role),
  );
  if (NEEDS_A_FIELD.has(command) && !typesIn) return null;
  // "Copy that" may be about anything they look at, unless something is selected to be copied.
  const isPicked = screen.elements.some(({ focused, selected }) => focused && selected === true);
  if (command === "copy" && points && !typesIn && !isPicked) return null;
  const keys = keysOf(command, screen);
  return keys === null ? null : { action: "press_keys", keys };
};

/** "Quit Safari" while Safari is in front. */
const leavesFrontApp = (body: string, screen: PlannerScreen) => {
  const name = /^(?:quit|exit) (.+)$/u.exec(body)?.[1];
  return name !== undefined && programsCalled(name, [screen.app], screen.os).length > 0
    ? ({ command: "quit", points: false } as const)
    : null;
};

const decided = (input: PlannerInput): PlannerAction | null => {
  const blocked = answerWithoutModel(input.screen);
  if (blocked !== null) return blocked;
  if (input.facts === undefined || input.approval !== undefined) return null;
  if (input.history.at(-1)?.who === "planner") return null;
  const body = bodyOf(input.request);
  if (body === null || body === "") return null;
  return shortcutFor(body, input) ?? openedByName(body, input);
};

/** A step that has been through `checkPlannerAction`: allowed, or to be done on the owner's yes. */
export type CheckedStep = Extract<PlannerCheck, { readonly action: PlannerAction }>;

/**
 * The next step when no model is needed for it, or null. After a step of the planner's own the
 * request may be done, half done or a new one, and that is for the model to say. The step comes out
 * checked, with `ok: false` when the owner has to say yes first. One the check refuses never does.
 */
export const answerFromFacts = (
  input: PlannerInput,
  context: Pick<PlannerCheckContext, "frontApp" | "allowTerminals"> = {},
): CheckedStep | null => {
  const action = decided(input);
  if (action === null) return null;
  const check = checkPlannerAction(action, input.screen, {
    ...context,
    // Nothing here names a control.
    shown: [],
    request: input.request,
  });
  return "action" in check ? check : null;
};

const YES =
  "yes|yeah|yea|yep|yup|sure|ok|okay|right|correct|exactly|absolutely|of course|do it|do that|go ahead|open it|that one|that's (?:it|right|the one)";
/** A yes and nothing else. "Okay, forget it" is none. */
const ACCEPTS = new RegExp(
  `^(?:${YES})(?:[\\s,.!]+(?:${YES}|please|thanks|thank you))*[\\s,.!]*$`,
  "u",
);
/** The planner's own question about a name. Any other question may name a program for any reason. */
const OFFERS = /\b(?:do you mean|which one)\b[^?]*\?$/u;
const NEGATES =
  /\b(?:\w+n't|dont|wont|cant|cannot|no|not|never|without|avoid|stop|except|instead of|rather than|forget)\b/u;

/** The owner's own words name this program, or they accept it from the question just asked. */
const isAskedFor = (program: string, { request, history }: PlannerInput): boolean => {
  if (isProgramNamed(request, program)) return true;
  if (isProgramMisspelled(request, program)) return false;
  const last = history.at(-1);
  const offer = last?.who === "planner" ? OFFERS.exec(plain(last.text)) : null;
  if (offer !== null && isProgramNamed(offer[0], program)) return ACCEPTS.test(plain(request));
  // "And do it there" goes on with what they said before, unless they said not to.
  const before = history.flatMap(({ who, text }) =>
    who === "owner" && isProgramNamed(text, program)
      ? [plain(text).replace(/^no[\s,.]+/u, "")]
      : [],
  );
  return (
    afterOpening(request) === null &&
    before.length > 0 &&
    !before.some((text) => NEGATES.test(text))
  );
};

/**
 * Opens a program only under a name the owner used. One that is spelled much the same, or that the
 * model thought of itself, is a question.
 */
const launched = (app: string, input: PlannerInput): PlannerAction | null => {
  const installed = programsOf(input);
  if (installed === null || isBlockedApp(app)) return null;
  const called = programsCalled(app, installed, input.screen.os);
  const found = called.length > 0 ? called : programsSpelledLike(app, installed);
  // They have been asked which of the two already.
  const isChosen = input.history.at(-1)?.who === "planner" && installed.includes(app);
  const only = isChosen ? app : found.length === 1 ? found[0] : undefined;
  if (only !== undefined && isAskedFor(only, input)) return { action: "launch_app", app: only };
  const near = (found.length > 0 ? found : programsBeginning(app, installed)).slice(0, MOST_NAMES);
  if (near.length === 0) {
    return ask(`I can't find ${app} on this computer. Which app do you want?`);
  }
  return ask(
    called.length > 0
      ? `Do you mean ${listed(near)}?`
      : `I can't find ${app}. Do you mean ${listed(near)}?`,
  );
};

const plainItem = (name: string) =>
  name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/(?:…|\.{3})\s*$/u, "")
    .replace(/[’‘]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim();

/** The menu item that is really there, or the question when none clearly is. */
const chosen = (path: ReadonlyArray<string>, { facts }: PlannerInput): PlannerAction | null => {
  const menu = facts?.menu;
  if (menu === undefined || menu.length === 0) return null;
  const isPath = (other: ReadonlyArray<string>) =>
    other.length === path.length &&
    other.every((name, nth) => plainItem(name) === plainItem(path[nth]!));
  const same = menu.find(isPath);
  if (same !== undefined) return { action: "choose_menu", path: same };
  const isLike = (other: ReadonlyArray<string>, nth: number) =>
    plainItem(other.at(nth) ?? "") === plainItem(path.at(nth) ?? "");
  const named = menu.filter((other) => isLike(other, -1));
  const [only] = named;
  // The same word in another menu, such as "Reset" under Format and under View, is another thing.
  if (only !== undefined && named.length === 1 && isLike(only, 0)) {
    return { action: "choose_menu", path: only };
  }
  const near = named.map((other) => other.join(" > "));
  return ask(
    near.length === 0
      ? `I can't find "${path.join(" > ")}" in the menu. What should I choose?`
      : `Do you mean ${listed(near.slice(0, MOST_NAMES))}?`,
  );
};

const HOME = /^(?:\/Users|[a-z]:[\\/]Users)[\\/]([^\\/]+)(?=[\\/]|$)/iu;
const EVERYBODYS = /^(?:shared|public)$/iu;

/** A home folder nobody mentioned is a guess at the owner's own. */
const openedAtHome = (target: string, input: PlannerInput): PlannerAction | null => {
  const [folder = "", person = ""] = HOME.exec(target.trim()) ?? [];
  if (folder === "" || EVERYBODYS.test(person)) return null;
  const plainPath = (path: string) => path.replaceAll("\\", "/").toLowerCase();
  const known = plainPath(folder);
  const { screen, request, history, facts } = input;
  if (facts?.home !== undefined && plainPath(facts.home) === known) return null;
  const seen = [
    request,
    screen.title,
    screen.address ?? "",
    ...history.flatMap(({ who, text }) => (who === "owner" ? [text] : [])),
    ...screen.elements.flatMap(({ name, value }) => [name, value ?? ""]),
    ...screen.windows.map(({ title }) => title),
  ].map(plainPath);
  if (seen.some((text) => `${text}/`.includes(`${known}/`))) return null;
  const rest = target.trim().slice(folder.length);
  const home = facts?.home?.replace(/[\\/]+$/u, "");
  return {
    action: "open_target",
    target: home ? `${home}${rest}` : `~${rest.replaceAll("\\", "/")}`,
  };
};

/** A model's answer with what is known about the computer put right. */
export const correctedByFacts = (action: PlannerAction, input: PlannerInput): PlannerAction => {
  switch (action.action) {
    case "launch_app":
      return launched(action.app, input) ?? action;
    case "choose_menu":
      return chosen(action.path, input) ?? action;
    case "open_target":
      return openedAtHome(action.target, input) ?? action;
    default:
      return action;
  }
};
