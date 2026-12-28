/**
 * Which installed program a spoken name means. Only the name's own words count: an app nobody
 * installed is never turned into another one because it does the same job.
 */

/** Companies put in front of the names of their programs. */
const MAKER = /^(?:microsoft|google|adobe|mozilla|apple|autodesk|corel|logitech|zoho) (?=\S)/u;
/** What some names end on and nobody says: "VLC media player", "Brave Browser", "OBS Studio". */
const UNSAID = /(?<=\S) (?:media player|player|browser|studio|pro|desktop|workplace)$/u;
const EDITION = /(?<=\S) (?:(?:19|20)\d\d|v?\d+(?: \d+)*)$/u;
const DIGITS = "zero one two three four five six seven eight nine".split(" ");

const allWordsOf = (name: string): string =>
  name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/\.(?:app|exe|us)$/u, "")
    .replace(/&/gu, " and ")
    .replace(/['’]/gu, "")
    .split(/[^\p{L}\p{N}+#]+/u)
    .filter(Boolean)
    .join(" ");

const wordsOf = (name: string): string =>
  allWordsOf(name).replace(/(?<=\S) app(?:lication)?$/u, "");

/** "Power Point" and "PowerPoint", "one password" and "1Password" are the same. */
const joined = (words: string): string =>
  words
    .split(" ")
    .map((word) => (DIGITS.includes(word) ? String(DIGITS.indexOf(word)) : word))
    .join("");

const without = (words: string, ...parts: ReadonlyArray<RegExp>) =>
  parts.reduce((rest, part) => rest.replace(part, ""), words);

/** Two words or more by their first letters: "vs code" for "Visual Studio Code". */
const shortened = (words: string): ReadonlyArray<string> => {
  const parts = words.split(" ");
  return parts.slice(2).map((_, nth) => {
    const at = nth + 2;
    const letters = parts.slice(0, at).map((part) => part[0]);
    return [...letters, ...parts.slice(at)].join("");
  });
};

/** The names a program goes by, the surest first. */
const namesOf = (program: string): ReadonlyArray<ReadonlyArray<string>> => {
  const full = wordsOf(program);
  const own = without(full, MAKER);
  const short = without(own, EDITION);
  return [
    [joined(full)],
    [joined(own), joined(short), joined(without(full, EDITION))],
    [joined(without(short, UNSAID)), ...shortened(short)],
  ];
};

/** The computer's own programs may be asked for with their maker's name: "Apple Notes". */
const OWN_MAKER = { macos: /^apple (?=\S)/u, windows: /^(?:microsoft|windows) (?=\S)/u };

const uniqueNames = (names: ReadonlyArray<string>): ReadonlyArray<string> => {
  const found = new Map<string, string>();
  for (const name of names) {
    const key = wordsOf(name);
    if (!found.has(key)) found.set(key, name);
  }
  return [...found.values()];
};

/**
 * The installed programs that go by exactly this name, in full or without what nobody says: "Chrome"
 * and "Google Chrome" both go by "chrome". More than one means the owner must say.
 */
export const programsCalled = (
  said: string,
  installed: ReadonlyArray<string>,
  os: "macos" | "windows",
): ReadonlyArray<string> => {
  const words = wordsOf(said);
  if (words === "") return [];
  const names = installed.map((program) => ({ program, names: namesOf(program) }));
  const asked = [...new Set([joined(words), joined(without(words, OWN_MAKER[os]))])];
  for (const name of asked) {
    const found = [0, 1, 2].flatMap((nth) =>
      names.filter((entry) => entry.names[nth]!.includes(name)),
    );
    if (found.length > 0) return uniqueNames(found.map((entry) => entry.program));
  }
  return [];
};

/** The programs whose name begins with these words and goes on: "Lightroom" and "Photo Booth". */
export const programsBeginning = (
  said: string,
  installed: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const words = wordsOf(said);
  if (words.length < 3) return [];
  return uniqueNames(
    installed.filter((program) => {
      const full = wordsOf(program);
      return [full, without(full, MAKER)].some((name) => name.startsWith(`${words} `));
    }),
  );
};

const editsBetween = (a: string, b: string): number => {
  let row = Array.from({ length: b.length + 1 }, (_, nth) => nth);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const swap = row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, swap));
    }
    row = next;
  }
  return row[b.length]!;
};

/**
 * Programs whose name is this one misspelled: one letter off, or two in a long name. Signs and
 * numbers have to be the same, for "Notepad++" is no slip for "Notepad".
 */
export const programsSpelledLike = (
  said: string,
  installed: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const name = joined(wordsOf(said));
  const most = name.length >= 9 ? 2 : name.length >= 5 ? 1 : 0;
  if (most === 0) return [];
  const marksOf = (its: string) => its.replace(/\p{L}+/gu, "");
  const isLike = (other: string) =>
    Math.abs(other.length - name.length) <= most &&
    marksOf(other) === marksOf(name) &&
    editsBetween(name, other) <= most;
  return uniqueNames(
    installed.filter((program) => namesOf(program).slice(0, 2).flat().some(isLike)),
  );
};

const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const TEENS =
  "ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const SIGNS: Readonly<Record<string, string>> = { plus: "+", sharp: "#", dot: "" };

const below100 = (word: string): number | null => {
  const places = [DIGITS.indexOf(word), TEENS.indexOf(word) + 10, (TENS.indexOf(word) + 2) * 10];
  if (places[0]! >= 0) return places[0]!;
  return TEENS.includes(word) ? places[1]! : TENS.includes(word) ? places[2]! : null;
};

/** "Two thousand" is 2000, "twenty twenty four" is 2024 and "three sixty five" is 365. */
const withNumbers = (words: ReadonlyArray<string>): string => {
  let text = "";
  let number: number | null = null;
  const close = () => {
    text += number ?? "";
    number = null;
  };
  for (const word of words) {
    const value = below100(word);
    if (value !== null) {
      // "Twenty four" and "hundred four" go on with the number. "Three sixty" begins another.
      const goesOn =
        number !== null &&
        number > 0 &&
        value > 0 &&
        (number % 100 === 0 || (number % 10 === 0 && number % 100 > 10 && value < 10));
      if (!goesOn) close();
      number = (number ?? 0) + value;
    } else if (number !== null && (word === "hundred" || word === "thousand")) {
      number *= word === "hundred" ? 100 : 1_000;
    } else {
      close();
      text += SIGNS[word] ?? word;
    }
  }
  close();
  return text;
};

/** Words that go before a program's name, and those that may come after it. */
const BEFORE =
  /^(?:the|my|a|an|that|this|our|up|to|into|in|on|over|back|out|me|us|app|application|program|open|launch|start|run|use|need|want|get|bring|pull|load|with|called|named|like|just|quick|real)$/u;
const AFTER =
  /^(?:up|app|application|program|thing|again|now|please|thanks|for|so|and|then|real|quick|quickly|instead|open|opened|running|going|started|back|first|next|if|because|or|to|on|here|too)$/u;
/** Too common in names to tell one program from another. */
const COMMON = /^(?:the|my|and|for|new|app|file|files|page|window|windows|manager|\d+)$/u;
const MOST_LIKE = 5;
const MOST_WORDS = 4;

/** Every run of whole words in a name, joined. "Photos: the best of" has no part to go by. */
const partsOf = (program: string): ReadonlyArray<string> => {
  if (/\s[-–—]|[–—]|[:;,!?|/()[\]{}"]|\.(?:\s|$)/u.test(program.trim())) return [];
  const words = without(wordsOf(program), MAKER).split(" ");
  return words.flatMap((_, from) =>
    words
      .slice(from)
      .map((_, more) => words.slice(from, from + more + 1))
      // "The browser" and "the desktop" are no names.
      .filter((part) => without(`- ${part.join(" ")}`, UNSAID) !== "-")
      .map((part) => part.join("")),
  );
};

/** "One note" is spelled out in OneNote, and a figure in 1Password. */
const writtenAs = (run: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...new Set([run.join(""), withNumbers(run)])].filter((name) => name.length > 1);

interface Run {
  readonly run: ReadonlyArray<string>;
  readonly before: ReadonlyArray<string>;
  readonly after: string | undefined;
}

const runsOf = (said: string): ReadonlyArray<Run> => {
  const words = allWordsOf(said).split(" ").filter(Boolean);
  return words.flatMap((_, from) =>
    words.slice(from, from + MOST_WORDS).map((_, more) => ({
      run: words.slice(from, from + more + 1),
      before: words.slice(0, from),
      after: words[from + more + 1],
    })),
  );
};

/** Ordinary words for what is on a screen and what is done with it, which programs are named too. */
const EVERYDAY =
  /^(?:(?:photo|picture|image|number|page|note|message|word|letter|movie|film|video|song|book|form|sheet|slide|doc|document|list|task|map|home|store|shop|drive|contact|name|date|phone|call|meeting|team|group|chat|game|color|colour|text|link|line|box|key|report|project|plan|table|chart|sign|voice|sound|screen|board|desk|media)s?|people|zoom|preview|record|draw|paint|sketch|scan|print|share|send|write|read|edit|play|search|find|view|show|watch|listen|talk|meet|stream|capture|snip|clip|cut|copy|paste|translate|measure|focus|motion)$/u;
const ARTICLE = /^(?:the|a|an|this|that|these|those)$/u;
const HAS_OBJECT = /^(?:in|out|it|this|that|these|those|them|the|my|a|an|all|every\w*)$/u;
const LEADS_TO_NAME =
  /^(?:open|launch|start|run|use|load|bring|pull|get|in|into|on|with|called|named|up|my)$/u;

/** Whether an everyday word is a name here: "open zoom" and "the numbers app", not "zoom in". */
const isUsedAsName = ({ before, after }: Run): boolean => {
  if (after !== undefined && /^(?:app|application|program)$/u.test(after)) return true;
  const [ahead = "", last = ""] = ["", "", ...before].slice(-2);
  if (ARTICLE.test(last)) {
    return /^(?:open|launch|start|run)$/u.test(ahead) && (after === undefined || AFTER.test(after));
  }
  return after === undefined || !HAS_OBJECT.test(after) || LEADS_TO_NAME.test(last);
};

/**
 * Whether these words name the program: its name or a whole word of it, joined, split or with the
 * number spoken. An everyday word has to be the whole name, and be used as one: "the photo" is no
 * Photo Booth. A name that is only spelled much the same is another program's: "Notion", "Motion".
 */
export const isProgramNamed = (said: string, program: string): boolean => {
  const names = new Set(namesOf(program).flat());
  const parts = new Set(partsOf(program));
  return runsOf(said).some((place) => {
    const { run } = place;
    const spoken = writtenAs(run);
    const isEveryday = run.every((word) => EVERYDAY.test(word));
    return (
      (spoken.some((name) => names.has(name)) && (!isEveryday || isUsedAsName(place))) ||
      (!isEveryday &&
        !run.every((word) => COMMON.test(word) || BEFORE.test(word) || AFTER.test(word)) &&
        spoken.some((name) => name.length > 3 && parts.has(name)))
    );
  });
};

/** Whether they hold a name that is spelled much the same and is not this one. */
export const isProgramMisspelled = (said: string, program: string): boolean =>
  !isProgramNamed(said, program) &&
  runsOf(said).some(({ run }) =>
    writtenAs(run).some((name) => programsSpelledLike(name, [program]).length > 0),
  );

/** What was said, less every place that says this name whole. */
export const withoutName = (said: string, name: string): string => {
  const words = wordsOf(name);
  return words === "" ? said : ` ${wordsOf(said)} `.replaceAll(` ${words} `, " ").trim();
};

/**
 * Installed programs whose name is close to some of these words: the whole name, a part of it, or
 * one misspelled. They are what the owner may mean and no more, so nothing is done on this alone.
 * The longest words that fit count, and words that fit more than a few programs tell nothing.
 */
export const programsLike = (
  said: string,
  installed: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const words = wordsOf(said).split(" ").filter(Boolean);
  const known = installed.map((program) => ({
    program,
    names: namesOf(program).flat(),
    parts: partsOf(program),
  }));
  const found: Array<string> = [];
  const taken = new Set<number>();
  for (let size = Math.min(MOST_WORDS, words.length); size > 0; size--) {
    for (let from = 0; from + size <= words.length; from++) {
      const run = words.slice(from, from + size);
      if (run.some((_, nth) => taken.has(from + nth))) continue;
      const before = words[from - 1];
      const after = words[from + size];
      // "The home page" and "the yearly numbers" are no programs.
      if (after !== undefined && !AFTER.test(after)) continue;
      if (size === 1 && before !== undefined && !BEFORE.test(before)) continue;
      if (run.every((word) => COMMON.test(word) || BEFORE.test(word) || AFTER.test(word))) continue;
      const spoken = writtenAs(run);
      const isNear = (program: string) =>
        spoken.some((name) => programsSpelledLike(name, [program]).length > 0);
      const fitting = [
        known.filter(({ names }) => spoken.some((name) => names.includes(name))),
        known.filter(({ parts }) => spoken.some((name) => name.length > 3 && parts.includes(name))),
        known.filter(({ program }) => isNear(program)),
      ].find((some) => some.length > 0);
      if (fitting === undefined) continue;
      run.forEach((_, nth) => taken.add(from + nth));
      const programs = uniqueNames(fitting.map(({ program }) => program));
      if (programs.length <= MOST_LIKE) found.push(...programs);
    }
  }
  return uniqueNames(found).slice(0, MOST_LIKE);
};

/** Whether a control, a file or a window goes by this name: "Photos", "Numbers.xlsx", "Notes (3)". */
export const isCalled = (name: string, said: string): boolean => {
  const bare = name.replace(/\.\w{1,5}$/u, "").replace(/\s*[([]?\d+[)\]]?\s*$/u, "");
  const wanted = joined(wordsOf(said));
  return wanted !== "" && [name, bare].some((entry) => joined(wordsOf(entry)) === wanted);
};

/** Whether these words stand in a longer name: "preview" in "Preview changes". */
export const isPartOfName = (name: string, said: string): boolean =>
  ` ${wordsOf(name)} `.includes(` ${wordsOf(said)} `);
