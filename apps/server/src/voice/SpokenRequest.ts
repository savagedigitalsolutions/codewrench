/**
 * How a whole spoken request is read, for the commands that need no model and for the planner. A
 * sentence counts only when it says one thing from its first word to its last. This only reads words:
 * who may give a command, and what may be done with it, is decided where it is used.
 */

export const LEAD =
  /^(?:(?:(?:hey|ok|okay)[\s,]+)?director\b|ok|okay|alright|all right|now|please|hey|um+|uh+|actually|wait)(?:[\s,.:-]+|$)/;
export const POLITE = /^(?:(?:can|could|would|will) you (?:please |just |quickly )*|go ahead and )/;
const TAIL = /(?:[\s,]+(?:please|now|right now|for me|thanks|thank you|again|director))$/;

/** Takes every match off, as often as it is there. */
export const peel = (text: string, part: RegExp): string => {
  let rest = text;
  while (part.test(rest)) rest = rest.replace(part, "");
  return rest;
};

/** Small letters, plain apostrophes and single spaces, with the punctuation kept. */
export const plain = (raw: string) =>
  raw
    .toLowerCase()
    .replace(/[’‘]/gu, "'")
    .replace(/["“”]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

/** The command without the courtesies around it, or null when it was asked rather than told. */
export const bodyOf = (raw: string): string | null => {
  const said = peel(plain(raw), LEAD);
  const asked = POLITE.exec(said)?.[0] ?? "";
  const rest = said.slice(asked.length);
  // "Open Notes?" wonders. "Could you open Notes?" asks for it.
  if (/\?[.!?\s]*$/u.test(rest) && asked === "") return null;
  return peel(rest.replace(/[.!?\s]+$/u, ""), TAIL).replace(/[,\s]+$/u, "");
};

export const UNDO =
  /^undo(?: (?:it|that|this|that last (?:one|thing|step)|the last (?:one|thing|step|change)|what you just did))?$/;
export const CLOSE = /^close (?:this|that|the current|this current) (window|tab)$/;
const APP =
  /^(open(?: up)?|launch|start(?: up)?|(?:switch|go|jump)(?: over| back)? to|bring up|pull up) (.+)$/;

export interface Opening {
  readonly verb: "open" | "switch";
  /** All that was said after the verb. */
  readonly what: string;
}

/** "Open Notes", "switch back to Notes". `body` comes from `bodyOf`. */
export const readOpening = (body: string): Opening | null => {
  const [, verb = "", what = ""] = APP.exec(body) ?? [];
  if (what === "") return null;
  return { verb: /^(?:open|launch|start)/.test(verb) ? "open" : "switch", what };
};

/** Loose ways to ask for a program. What the owner dictates or looks for is no request for one. */
const MAY_OPEN =
  /\b(?:open|launch|start|run|load|boot|fire|bring|pull|put|get|give|show|use|need|want|have|try|see|(?:hop|jump|pop|switch|swap|flip|change|move|go|going|head|get|take me|be)(?: \w+)? (?:in|into|to|over|on|onto|back)|back to|over to)\b/u;
const GIVES_TEXT =
  /^(?:type|write|enter|fill|add|say|reply|answer|search|google|look up|find|call|name|rename|label|title|replace)\b/u;

/**
 * What follows the words that may ask for a program, or null. "Can I get the calculator up" may
 * and so may "I need the report", so this tells only when to look for a name, never what to do.
 */
export const afterOpening = (raw: string): string | null => {
  const said = peel(plain(raw), LEAD).replace(POLITE, "");
  if (GIVES_TEXT.test(said)) return null;
  const found = MAY_OPEN.exec(said);
  return found === null ? null : said.slice(found.index + found[0].length).trim() || null;
};

/** The name in "the Word app". Without "app", "the word" may be anything: `article` tells. */
export const readAppName = (what: string) => {
  const bare = what.replace(/ app(?:lication)?$/, "");
  const name = bare.replace(/^(?:the|my) /, "");
  return { name, isCalledApp: bare !== what, article: name !== bare };
};

/** Commands with one usual shortcut. `this` is set when they point: "print this", "close it". */
export type UsualCommand =
  | "quit"
  | "close"
  | "close_tab"
  | "close_window"
  | "new_tab"
  | "new_window"
  | "reopen_tab"
  | "print"
  | "find"
  | "save"
  | "undo"
  | "redo"
  | "copy"
  | "paste"
  | "select_all"
  | "reload"
  | "back"
  | "forward"
  | "zoom_in"
  | "zoom_out"
  | "zoom_reset"
  | "full_screen"
  | "minimise";

const THIS = "(?:it|this|that)";
const the = (what: string) => `(?:(?:this|that|the|the current|this current) )?(?:${what})`;
const PAGE = "page|web ?page|document|doc|file|sheet|spreadsheet|presentation";
const NEW = "(?:(?:open|make|give me|start) )?(?:(?:a|another|a new|a brand new|new)) ";
const USUAL: ReadonlyArray<readonly [UsualCommand, string]> = [
  ["quit", `quit(?: this)?|(?:quit|exit|close) ${the("app|application|program")}`],
  ["close", `close ${THIS}`],
  ["close_tab", `close ${the("tab")}`],
  ["close_window", `close ${the("window")}`],
  ["new_tab", `${NEW}tab`],
  ["new_window", `${NEW}window`],
  [
    "reopen_tab",
    "(?:reopen|bring back|restore) (?:the |that |my )?(?:last |closed )*tab(?: (?:i|you) (?:just )?closed)?",
  ],
  ["print", `print(?: ${THIS}| ${the(PAGE)})?(?: out)?`],
  ["find", `(?:find|search) (?:on|in) ${the(PAGE)}|find`],
  ["save", `save(?: ${THIS}| ${the(`${PAGE}|changes|work`)}| my (?:changes|work|file|document))?`],
  ["redo", `redo(?: ${THIS}| (?:that|the) last (?:one|thing|step|change))?`],
  ["copy", `copy(?: ${THIS}| ${the("selection|selected text")})?`],
  ["paste", `paste(?: ${THIS})?(?: (?:in|here|in here))?`],
  ["select_all", "select (?:all|everything)(?: (?:here|in here|on (?:the|this) page))?"],
  ["reload", `(?:reload|refresh)(?: ${THIS}| ${the("page|web ?page|tab|site|website")})?`],
  ["back", "(?:go )?back(?: (?:a|one) page)?"],
  ["forward", "(?:go )?forward(?: (?:a|one) page)?"],
  ["zoom_in", "zoom in(?: (?:a (?:bit|little|little bit)|more|a bit more|a little more))?"],
  ["zoom_out", "zoom out(?: (?:a (?:bit|little|little bit)|more|a bit more|a little more))?"],
  ["zoom_reset", "reset (?:the )?zoom|actual size"],
  [
    "full_screen",
    `(?:(?:go|enter|switch to|make ${THIS}|make ${the("window")}) )?full ?screen(?: mode)?`,
  ],
  ["minimise", `minimi[sz]e(?: ${THIS}| ${the("window")})?`],
];
const USUAL_RULES = USUAL.map(
  ([command, words]) => [command, new RegExp(`^(?:${words})$`)] as const,
);
const POINTS = / (?:it|this|that)(?: (?:out|in|here|in here|full ?screen(?: mode)?))?$/;

/** The usual command that is the whole of `body`, which comes from `bodyOf`. */
export const readUsualCommand = (
  body: string,
): { readonly command: UsualCommand; readonly points: boolean } | null => {
  if (UNDO.test(body)) return { command: "undo", points: false };
  const command = USUAL_RULES.find(([, rule]) => rule.test(body))?.[0];
  return command === undefined ? null : { command, points: POINTS.test(body) };
};
