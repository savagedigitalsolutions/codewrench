import type { PlannerAction, PlannerElement, PlannerScreen } from "./ComputerPlannerActions.ts";

/**
 * Finds the one control whose name the owner said, over the whole screen, also the part that has
 * to be scrolled to. Spelling, accents and numbers in words do not matter: "hannah wozniak" is
 * "Hanna Woźniak" and "order five nineteen" is "Order #519".
 */

/** Letters that do not come apart into a plain letter and an accent. */
const PLAIN: Record<string, string> = { ł: "l", ø: "o", đ: "d", ß: "ss", æ: "ae", œ: "oe", ı: "i" };
const UNITS =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  );
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
/** Words that point at nothing by themselves. */
const LITTLE = new Set(
  "a an the this that these those to in on of for and or my me i it its is are at by with from up out off be as all one ones open show go get bring take press click hit tap choose pick select find look please can could you would want need now okay ok no not yes actually just then there here where what which who will was do does did have has let s t m d re ve ll".split(
    " ",
  ),
);

const valueOf = (word: string): number | null => {
  const unit = UNITS.indexOf(word);
  if (unit !== -1) return unit;
  const ten = TENS.indexOf(word);
  return ten === -1 ? null : 20 + 10 * ten;
};

/** "five nineteen" is 519, "twenty one" is 21 and "three point one" is 3.1. */
const joinNumbers = (words: ReadonlyArray<string>): ReadonlyArray<string> => {
  const out: Array<string> = [];
  for (let at = 0; at < words.length;) {
    let text = "";
    let count = 0;
    let end = at;
    for (; end < words.length; end++) {
      const value = valueOf(words[end]!);
      const next = valueOf(words[end + 1] ?? "");
      if (words[end] === "point" && count > 0 && next !== null) text += ".";
      else if (value === null) break;
      else if (value >= 20 && next !== null && next > 0 && next < 10) {
        text += value + next;
        end += 1;
        count += 1;
      } else {
        text += value;
        count += 1;
      }
    }
    if (count > 1 || (count === 1 && words[at] !== "one")) {
      out.push(text);
      at = end;
    } else {
      out.push(words[at]!);
      at += 1;
    }
  }
  return out;
};

/** The words of a text that say something, in one spelling. */
export const wordsIn = (text: string): ReadonlyArray<string> =>
  joinNumbers(
    text
      .toLowerCase()
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .replace(/[łøđßæœı]/gu, (letter) => PLAIN[letter]!)
      .replace(/(?<=\p{L})['’]s\b/gu, "")
      .match(/\d+(?:[.:]\d+)*|\p{L}+/gu) ?? [],
  )
    .filter((word) => !LITTLE.has(word))
    .map((word) => (word.length > 3 ? word.replace(/(?<!s)s$/u, "") : word));

const isWithin = (a: string, b: string, most: number): boolean => {
  let row = Array.from({ length: b.length + 1 }, (_, nth) => nth);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next.push(
        Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)),
      );
    }
    row = next;
  }
  return row[b.length]! <= most;
};
/** The consonants one hears, so that "Bolio" and "Beaulieu" are the same. */
export const soundOf = (word: string) =>
  word
    .replace(/ph/gu, "f")
    .replace(/[cq]/gu, "k")
    .replace(/z/gu, "s")
    .replace(/(?<=.)[aeiouyhw]/gu, "")
    .replace(/(.)\1+/gu, "$1");
/** A name that was misheard or misspelled: a letter or two off, or the same by ear. */
export const isClose = (a: string, b: string) => {
  const shorter = Math.min(a.length, b.length);
  if (/\d/u.test(a + b) || shorter < 4) return false;
  return (
    (shorter >= 5 && isWithin(a, b, shorter >= 8 ? 2 : 1)) ||
    (soundOf(a) === soundOf(b) && soundOf(a).length > 1)
  );
};

/** Two or three words that each start with a capital, as people's names do. */
const LIKE_A_PERSON = /^\p{Lu}[\p{L}'’.-]+(?: \p{Lu}[\p{L}'’.-]*){1,2}$/u;
/** From this many different names on, a word tells nothing about which control is meant. */
const COMMON = 4;
/** How much of its name has to be said. */
const HALF = 0.5;

/** A field that only takes text is none: a press on it does nothing the owner asked for. */
const isPressable = ({ actions }: PlannerElement) =>
  actions.some((action) => action === "press" || action === "select" || action === "expand");
const nameOf = (element: PlannerElement) => element.name.trim();

interface Fit {
  readonly words: ReadonlyArray<string>;
  readonly matched: ReadonlyArray<string>;
  readonly exact: number;
}
/** More of the owner's words first, then more of them as they are, then the name with less left. */
const byFit = (a: Fit, b: Fit) =>
  b.matched.length - a.matched.length || b.exact - a.exact || a.words.length - b.words.length;

interface NameMatch {
  readonly element: PlannerElement;
  readonly words: ReadonlyArray<string>;
}

/**
 * The controls that fit best, best kind of match only. One entry means that a single name stands
 * out, more than one that the words fit several names equally well.
 */
const namedControls = (request: string, screen: PlannerScreen): ReadonlyArray<NameMatch> => {
  const said = [...new Set(wordsIn(request))];
  const byName = Map.groupBy(
    screen.elements.filter((entry) => isPressable(entry) && nameOf(entry) !== ""),
    (entry) => wordsIn(nameOf(entry)).join(" "),
  );
  byName.delete("");
  const read = [...byName].map(([key, elements]) => {
    const words = [...new Set(key.split(" "))];
    const exact = said.filter((word) => words.includes(word));
    const close =
      // Only next to a word of the same name that fits as it is.
      exact.length > 0 && LIKE_A_PERSON.test(nameOf(elements[0]!))
        ? said.filter(
            (word) =>
              !exact.includes(word) &&
              words.some((other) => !said.includes(other) && isClose(word, other)),
          )
        : [];
    return { elements, words, matched: [...exact, ...close], exact: exact.length };
  });
  const names = new Map(
    said.map((word) => [word, read.filter(({ matched }) => matched.includes(word)).length]),
  );
  const fits = read.filter(
    ({ words, matched }) =>
      matched.some((word) => names.get(word)! < COMMON) && matched.length / words.length >= HALF,
  );
  const [best] = fits.toSorted(byFit);
  return fits
    .filter((entry) => byFit(entry, best!) === 0)
    .flatMap(({ elements, matched }) => elements.map((element) => ({ element, words: matched })));
};

/** What an action is about, in words: the control and what it says, or the text of the action. */
const wordsOfAction = (
  action: PlannerAction,
  screen: PlannerScreen,
  typed = true,
): ReadonlyArray<string> => {
  const control =
    "ref" in action ? screen.elements.find(({ ref }) => ref === action.ref) : undefined;
  const parent = screen.elements.find(({ ref }) => ref === control?.parent);
  const own = [control?.name, control?.value, parent?.name];
  switch (action.action) {
    case "set_element_text":
      return wordsIn([...own, typed ? action.text : ""].join(" "));
    case "choose_menu":
      return wordsIn(action.path.join(" "));
    case "launch_app":
      return wordsIn(action.app);
    case "open_target":
      return wordsIn(action.target);
    default:
      return wordsIn(own.join(" "));
  }
};

/**
 * What can be about the wrong control. A question stays one: a name on the screen does not make it
 * needless. A shortcut often is the named control, as cmd+s is "Save".
 */
const ACTS: ReadonlySet<PlannerAction["action"]> = new Set([
  "press_element",
  "set_element_text",
  "choose_menu",
  "launch_app",
  "open_target",
]);

/**
 * The one control the owner named, when the action is about something else: another control, or
 * the name typed into a field. Null when no name stands out, or when the action
 * answers a word of the owner's that the name leaves out.
 */
export const namedInstead = (
  action: PlannerAction,
  request: string,
  screen: PlannerScreen,
): PlannerElement | null => {
  if (!ACTS.has(action.action)) return null;
  const matches = namedControls(request, screen).filter(
    ({ element }) => element.enabled && element.secure !== true,
  );
  if (matches.length === 0) return null;
  const ref = "ref" in action ? action.ref : null;
  if (
    matches.some(
      ({ element }) =>
        element.ref === ref ||
        element.parent === ref ||
        element.ref === screen.elements.find((entry) => entry.ref === ref)?.parent,
    )
  )
    return null;
  // A row and the link inside it are one thing. Two rows with one name are not.
  const inner = matches.filter(
    ({ element }) => !matches.some((other) => other.element.parent === element.ref),
  );
  if (inner.length > 1) return null;
  const { element, words } = inner[0]!;
  const said = new Set(wordsIn(request));
  const used = wordsOfAction(action, screen).filter((word) => said.has(word));
  if (used.some((word) => !words.includes(word))) return null;
  return element;
};

/** The owner asked for text to go somewhere, so typing it is no detour. */
const ASKS_FOR_TYPING = /\b(?:typ(?:e|ing)|enter|write|writing|fill|put|insert|search|look up)\b/iu;
/** One word in another form: "download" and "downloading", or "log in" and "Login". */
const isFormOf = (a: string, b: string) =>
  a === b || (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a)));

/**
 * Whether the owner's words fit what the action is about too, or may do: a control without any
 * words cannot tell. Text to type only counts when the owner asked for typing. Otherwise it is the
 * owner's own and says nothing about the field.
 */
export const isNamedToo = (
  action: PlannerAction,
  request: string,
  screen: PlannerScreen,
): boolean => {
  const inside =
    "ref" in action
      ? screen.elements
          .filter(({ parent }) => parent !== undefined && parent === action.ref)
          .flatMap(({ name }) => wordsIn(name))
      : [];
  const types = action.action === "set_element_text";
  const about = [
    ...wordsOfAction(action, screen, types && ASKS_FOR_TYPING.test(request)),
    ...inside,
  ];
  if (about.length === 0) return !types || ASKS_FOR_TYPING.test(request);
  const said = wordsIn(request);
  return about.some((word) => said.some((other) => isFormOf(word, other)));
};
