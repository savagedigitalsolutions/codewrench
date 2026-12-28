import {
  bodyOf,
  CLOSE,
  LEAD,
  peel,
  plain,
  POLITE,
  readAppName,
  readOpening,
  UNDO,
} from "./SpokenRequest.ts";
import { classifyDirectorTurn, splitRefusal } from "./voiceDirectorListener.ts";

/**
 * The computer commands that need no model: a closed list, read from the words of one turn. A
 * sentence counts only when it is such a command from its first word to its last. "Open Notes and
 * write three ideas", "Should I open Notes?" and "I opened Notes" are not, and go on to the Director.
 */

/** An app people ask for by name, and what each kind of computer may call it. */
export interface KnownApp {
  readonly label: string;
  readonly mac: ReadonlyArray<string>;
  readonly windows: ReadonlyArray<string>;
}

export type ScrollTo = "down" | "up" | "top" | "bottom";

export type ComputerCommand =
  | {
      readonly action: "open_app" | "switch_app";
      readonly app: KnownApp;
      /** The computer they named ("on my PC"), in small letters. Null means the one they talk to. */
      readonly on: string | null;
    }
  | { readonly action: "type"; readonly text: string }
  | { readonly action: "scroll"; readonly to: ScrollTo }
  | { readonly action: "close_window"; readonly what: "window" | "tab" }
  | { readonly action: "undo" };

interface AppEntry {
  readonly label: string;
  /** How people say it. The label counts as well. */
  readonly said?: ReadonlyArray<string>;
  /** The names it is installed under, where they differ from the label. */
  readonly mac?: ReadonlyArray<string>;
  readonly windows?: ReadonlyArray<string>;
  /** Also the name of something in CodeWrench, so it needs "the ... app". */
  readonly ambiguous?: true;
}

// Blocked apps are listed too, so the owner hears that they are off limits. This list does not
// decide that: `checkPlannerAction` does, and the desktop app once more.
const APPS: ReadonlyArray<AppEntry> = [
  { label: "Safari" },
  {
    label: "Google Chrome",
    said: ["chrome"],
    windows: ["Google Chrome", "Chrome"],
  },
  { label: "Firefox", said: ["mozilla firefox"], windows: ["Firefox", "Mozilla Firefox"] },
  { label: "Microsoft Edge", said: ["edge"] },
  { label: "Brave", said: ["brave browser"], mac: ["Brave Browser"] },
  { label: "Finder" },
  {
    label: "File Explorer",
    said: ["windows explorer"],
    windows: ["File Explorer", "Windows Explorer"],
  },
  { label: "Notes", said: ["apple notes"] },
  { label: "Sticky Notes", mac: ["Stickies"] },
  { label: "Notepad" },
  { label: "TextEdit", said: ["text edit"] },
  { label: "Microsoft Word", said: ["word"], windows: ["Word", "Microsoft Word"] },
  { label: "Microsoft Excel", said: ["excel"], windows: ["Excel", "Microsoft Excel"] },
  {
    label: "Microsoft PowerPoint",
    said: ["powerpoint", "power point"],
    windows: ["PowerPoint", "Microsoft PowerPoint"],
  },
  { label: "Microsoft OneNote", said: ["onenote", "one note"], windows: ["OneNote"] },
  { label: "Keynote" },
  { label: "Pages", ambiguous: true },
  { label: "Numbers", ambiguous: true },
  { label: "Calculator" },
  { label: "Spotify" },
  { label: "Music", said: ["apple music"], ambiguous: true },
  { label: "Photos", said: ["apple photos"], ambiguous: true },
  { label: "Preview", ambiguous: true },
  { label: "Calendar", said: ["apple calendar"], ambiguous: true },
  { label: "Reminders", ambiguous: true },
  { label: "Maps", said: ["apple maps"], ambiguous: true },
  { label: "Contacts", ambiguous: true },
  { label: "QuickTime Player", said: ["quicktime", "quick time"] },
  { label: "VLC", windows: ["VLC media player", "VLC"] },
  { label: "Paint", ambiguous: true },
  { label: "Snipping Tool" },
  { label: "Notion" },
  { label: "Obsidian" },
  { label: "Figma" },
  { label: "Canva" },
  { label: "Zoom", said: ["zoom workplace"], mac: ["zoom.us", "Zoom Workplace", "Zoom"] },
  { label: "OBS", said: ["obs studio"], windows: ["OBS Studio"] },
  {
    label: "Adobe Lightroom Classic",
    said: ["lightroom classic"],
    windows: ["Adobe Lightroom Classic", "Lightroom Classic"],
  },
  { label: "Adobe Lightroom", said: ["lightroom"] },
  { label: "Adobe Photoshop", said: ["photoshop"] },
  { label: "Adobe Illustrator", said: ["illustrator"] },
  { label: "Adobe Premiere Pro", said: ["premiere", "premiere pro"] },
  { label: "Adobe After Effects", said: ["after effects"] },
  { label: "DaVinci Resolve", said: ["da vinci resolve"] },
  { label: "Final Cut Pro", said: ["final cut"] },
  { label: "CapCut", said: ["cap cut"] },
  // Off limits, and never the name of anything in CodeWrench.
  { label: "1Password", said: ["one password"] },
  { label: "Bitwarden" },
  { label: "LastPass", said: ["last pass"] },
  { label: "Dashlane" },
  { label: "Keychain Access" },
  { label: "Microsoft Outlook", said: ["outlook"] },
  { label: "Slack" },
  { label: "WhatsApp" },
  { label: "Telegram" },
  { label: "Discord" },
  { label: "System Settings", said: ["system preferences"] },
  { label: "Control Panel" },
  { label: "PowerShell", said: ["windows powershell"] },
  { label: "Mail", said: ["apple mail"], ambiguous: true },
  { label: "Messages", ambiguous: true },
  { label: "Terminal", ambiguous: true },
];

const namesOf = ({ label, said = [] }: AppEntry) => [label.toLowerCase(), ...said];
const knownApp = ({ label, mac = [label], windows = [label] }: AppEntry): KnownApp => ({
  label,
  mac,
  windows,
});
const BY_NAME = new Map(
  APPS.flatMap((entry) =>
    namesOf(entry).map((name) => [name, { entry, app: knownApp(entry) }] as const),
  ),
);

const STOP =
  /^(?:(?:no|nope|never ?mind|wait|hey|ok|okay|please|just|director)[\s,.!-]+)*(?:stop|halt|abort)(?:[\s,.!-]+(?:stop|it|that|this|now|right there|everything|scrolling|please|the computer|using (?:my|the) computer|what you're doing))*[\s.!]*$|^(?:(?:no|please)[\s,.!-]+)*cancel (?:that|it)[\s.!]*$/;

const STOP_LEAD =
  /^(?:no|nope|never ?mind|wait|hey|okay|ok|alright|all right|please|just|now|um+|uh+|actually|director|i said|i mean|(?:can|could|would|will) you)(?:[\s,.!?:-]+|$)/;
const STOP_WORD = /^(?:stop|halt|abort|cancel|hold on)(?=[\s,.!?:-]|$)[\s,.!?:-]*/;
/** What may follow "stop" without saying anything more than that. */
const STOP_REST =
  /^(?:it|that|this|now|right now|right away|right there|right here|immediately|everything|please|okay|ok|thanks|thank you|director|i said|(?:typing|scrolling|opening|closing|switching|moving)(?: (?:it|that|this))?|the computer|using (?:my|the) computer|doing (?:it|that|this)|(?:for )?a (?:second|sec|minute|moment)|what you're doing)(?:[\s,.!?:-]+|$)/;

/** Words that only stop when nothing else is said with them. */
const ENOUGH =
  /^(?:(?:no|hey|ok|okay|please|now|director|um+|uh+)[\s,.!-]+)*(?:wait|(?:that'?s |that is )?enough|quit (?:it|that)|never ?mind)(?:[\s,.!-]+(?:wait|now|it|that|please|director|enough|never ?mind|thanks|thank you|a (?:second|sec|minute|moment)))*[\s.!?]*$/;
/** "Make it stop", and not "don't stop". What stands before a comma or a full stop is apart. */
const saysStop = (said: string) =>
  said
    .split(/[.,!?;:]/u)
    .some((part) => /^(?:(?!\b(?:don'?t|do not|never)\b).)*?\bstop\b/u.test(part));

/**
 * "Stop", "never mind, stop", "stop it now". It may be read from an unfinished transcript as well:
 * hearing it too early only ends something. While a command has control, every sentence with "stop"
 * in it counts, and so do other words for it at the beginning or on their own. `more` is one that
 * says something else too, "stop by the store", which the Director should hear as well.
 */
export const readStop = (raw: string, state?: "busy"): "only" | "more" | null => {
  const said = plain(raw);
  if (STOP.test(said)) return "only";
  if (state === undefined) return null;
  if (ENOUGH.test(said)) return "only";
  const told = peel(said, STOP_LEAD);
  if (!STOP_WORD.test(told)) return saysStop(said) ? "more" : null;
  let rest = told;
  while (STOP_WORD.test(rest) || STOP_REST.test(rest))
    rest = rest.replace(STOP_WORD, "").replace(STOP_REST, "");
  return rest === "" ? "only" : "more";
};

const SCROLL =
  /^(?:scroll|page) (down|up)(?: (?:a (?:bit|little|page|little bit)(?: more)?|more|one page|further))?(?: (?:here|on this page))?$/;
const SCROLL_TO =
  /^scroll (?:(?:all the way )?(?:down |up )?to the (?:very )?(top|bottom|end)|all the way (up|down))(?: of (?:the|this) page)?$/;
const readScroll = (body: string): ScrollTo | null => {
  const by = SCROLL.exec(body)?.[1];
  if (by === "down" || by === "up") return by;
  const to = SCROLL_TO.exec(body);
  if (to === null) return null;
  return to[1] === "top" || to[2] === "up" ? "top" : "bottom";
};

const OWN_COMPUTER = /^(?:this|my|the) computer$/;
const KINDS = /^(?:my |the )?(mac|macbook|windows pc|windows computer|windows|pc)$/;

/** Splits "chrome on my pc". A computer nobody knows makes the whole thing no command. */
const readPlace = (
  what: string,
  devices: ReadonlyArray<string>,
): { readonly name: string; readonly on: string | null } | null => {
  const at = what.lastIndexOf(" on ");
  if (at < 0) return { name: what, on: null };
  const name = what.slice(0, at);
  const place = what.slice(at + 4);
  if (OWN_COMPUTER.test(place)) return { name, on: null };
  const named = devices.map(plain).find((device) => device === place.replace(/^(?:my|the) /, ""));
  if (named !== undefined) return { name, on: named };
  const kind = KINDS.exec(place)?.[1];
  return kind === undefined ? null : { name, on: kind.startsWith("mac") ? "mac" : "windows" };
};

const readApp = (body: string, devices: ReadonlyArray<string>): ComputerCommand | null => {
  const opening = readOpening(body);
  const place = opening === null ? null : readPlace(opening.what, devices);
  if (opening === null || place === null) return null;
  const { name, isCalledApp, article } = readAppName(place.name);
  // "The word" and "the notes" are not apps. "The Word app" is.
  if (!isCalledApp && article) return null;
  const found = BY_NAME.get(name);
  if (found === undefined || (found.entry.ambiguous && !isCalledApp)) return null;
  return {
    action: opening.verb === "open" ? "open_app" : "switch_app",
    app: found.app,
    on: place.on,
  };
};

/** "In the search box", also with where that is behind it: "in the search up there, with the dots". */
const PLACE_TO_TYPE =
  /\b(?:in|into|on|to|at|inside|under) (?:the|this|that|my) (?:[\p{L}'-]+ ){0,3}(?:box|field|bar|app|window|document|doc|page|note|cell|form|chat|tab|computer|screen|line|title|subject|search|editor|browser)(?:$| (?:(?:up|down|over|right) )?(?:here|there)\b| (?:at|on) (?:the )?(?:top|bottom|left|right)\b)/u;

/** Text that asks for something to be written, or that carries a second order. */
const NOT_THE_WORDS_TO_TYPE = [
  /^(?:up|of|out|over|something|anything|whatever|what|everything|this|that|it|these|those|the following|in|into|here|there|faster|slower|again|for|as|with)\b/,
  /^(?:an?|the|my|our|your|his|her|their|some|another) (?:[\p{L}'-]+ ){0,3}(?:e-?mails?|messages?|notes?|repl(?:y|ies)|answers?|letters?|lists?|summar(?:y|ies)|posts?|captions?|paragraphs?|sentences?|texts?|reports?|responses?|passwords?|passcodes?|pin|codes?|address(?:es)?|names?|number|signature|ideas?)\b/u,
  /\b(?:and|then|and then)[\s,]+(?:then )?(?:press|hit|click|tap|send|submit|save|search|open|close|enter|return|scroll|go|post|publish|delete|switch|copy|paste|undo|stop)\b/,
  PLACE_TO_TYPE,
  /\b(?:in|into) (?:here|there)$/,
  /\b(?:password|passcode)\b/,
  // "Type 2 diabetes", "type A personality".
  /^(?:[abc12]|one|two) (?:[\p{L}'-]+ ){0,2}(?:diabet\p{L}+|personalit\p{L}+|errors?|blood)\b/u,
];

const endsOnAnApp = (words: string): boolean => {
  const last = /\b(?:in|into) (?:the )?(.+?)(?: app)?$/.exec(words)?.[1];
  return last !== undefined && BY_NAME.has(last);
};

const readTyping = (raw: string): ComputerCommand | null => {
  // The Director already knows which sentences are words to type, and which only announce them.
  const turn = classifyDirectorTurn(raw, { dictation: null, offeredOpen: false, triaging: false });
  if (turn.kind !== "literal" || turn.mode !== null) return null;
  const found = /\btype[\s,:]+(\S.*)$/isu.exec(raw.trim());
  const before = found === null ? "" : raw.trim().slice(0, found.index);
  if (found === null || bodyOf(`${before} type x`) !== "type x") return null;
  const isAsked = POLITE.test(`${peel(plain(before), LEAD)} `);
  const text = (found[1] ?? "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .replace(/,? (?:please|for me)[.!?]*$/iu, "")
    .replace(isAsked ? /[.?]+$/u : /\.+$/u, "")
    .trim();
  const words = plain(text);
  const isSeveral = /[.!?;]\s+\S/u.test(text);
  const isOther = NOT_THE_WORDS_TO_TYPE.some((pattern) => pattern.test(words));
  if (words === "" || isSeveral || isOther || endsOnAnApp(words)) return null;
  return { action: "type", text };
};

/**
 * The command in these words, or null when they are anything else. `devices` are the names of the
 * computers that are online, for "open Notes on the studio Mac". Stop is read by `readStop`.
 */
export const readComputerCommand = (
  raw: string,
  devices: ReadonlyArray<string> = [],
): ComputerCommand | null => {
  // "No, not that. Open Safari." takes something back and then asks for this.
  const text = splitRefusal(raw)?.rest ?? raw;
  const typing = readTyping(text);
  if (typing !== null) return typing;
  const body = bodyOf(text);
  if (body === null) return null;
  if (UNDO.test(body)) return { action: "undo" };
  const close = CLOSE.exec(body)?.[1];
  if (close === "window" || close === "tab") return { action: "close_window", what: close };
  const to = readScroll(body);
  return to === null ? readApp(body, devices) : { action: "scroll", to };
};
