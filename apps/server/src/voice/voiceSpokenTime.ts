export type Span = "day" | "week" | "month" | "quarter" | "year";
/** "other" is any time but the day, week, month, quarter or year still running. */
export type SaidSpan = Span | "other" | null;

/** Stands where a figure's own name was, so the words around it never join up into a date. */
export const NAME_GAP = "#";
/** Stands where a time already understood was, for the same reason. */
const GAP = " ~ ";

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
] as const;
const M = `(${MONTH_NAMES.join("|")})`;
const Y = "((?:19|20)\\d\\d)";
const D = "(0?[1-9]|[12]\\d|3[01])";
const MM = "(0?[1-9]|1[0-2])";
const ORD = "(?:st|nd|rd|th)";
/** Words that only lead into a time. "By March" and "until March" stop before it, so they aren't here. */
const PREP = "(?:(?:in|for|during|since|from|on|to|through|of|as of) )?";
const UNIT = "(day|week|month|quarter|year)";
const THIS =
  "(?:this|the|current|my|our|all|whole|entire|full)(?: (?:current|whole|entire|full|calendar))?";
const WEEKDAY = "(?:mon|tues|wednes|thurs|fri|satur|sun)days?";

const ORDINALS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
  "eleventh",
  "twelfth",
  "thirteenth",
  "fourteenth",
  "fifteenth",
  "sixteenth",
  "seventeenth",
  "eighteenth",
  "nineteenth",
];
const ordinal = (value: number) =>
  `${value}${(value > 10 && value < 14 ? "" : ["", "st", "nd", "rd"][value % 10]) || "th"}`;
const ORDINAL_WORDS = new Map<string, string>([
  ...ORDINALS.map((word, index) => [word, ordinal(index + 1)] as const),
  ["twentieth", "20th"],
  ["thirtieth", "30th"],
  ...ORDINALS.slice(0, 9).map((word, i) => [`twenty ${word}`, ordinal(21 + i)] as const),
  ["thirty first", "31st"],
]);
const NUMBER_WORD =
  "(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|dozen)";
const SHORT_MONTHS = new Map(
  MONTH_NAMES.flatMap((name) => (name === "may" ? [] : [[name.slice(0, 3), name] as const])).concat(
    [["sept", "september"]],
  ),
);

const all = (source: string) => new RegExp(`\\b${source}\\b`, "g");
const ORDINAL_WORD = all(`(${[...ORDINAL_WORDS.keys()].toReversed().join("|")})`);
const SHORT_MONTH = all(`(${[...SHORT_MONTHS.keys()].join("|")})`);
const TO_DATE: Record<string, string> = { w: "week", m: "month", q: "quarter", y: "year" };
const POSSESSIVE =
  /\b((?:(?:to|yester)day|tomorrow|tonight|day|week|weekend|month|quarter|year|morning|afternoon|evening|night|summer|autumn|fall|winter|spring|january|february|march|april|may|june|july|august|september|october|november|december|(?:19|20)\d\d)s?)'s?(?![a-z0-9'])/g;
/** The different ways of saying one date, in one form. */
const evenOut = (words: string, thisYear: number) =>
  words
    // "Yesterday's sign-ups", which speech recognition also writes as "yesterdays".
    .replace(POSSESSIVE, "$1")
    .replace(/\b(yesterday|today|tomorrow|tonight)s\b/g, "$1")
    .replace(/\b(this|current) (day|week|month|quarter|year)s\b/g, "$1 $2")
    .replace(/\b([wmqy])tds?\b/g, (_, unit: string) => `${TO_DATE[unit]} to date`)
    // "First of all" and "first-time clients" are not dates.
    .replace(/\b(?:first of all|(?:at )?first time|at first)\b/g, " ")
    .replace(ORDINAL_WORD, (word) => ORDINAL_WORDS.get(word)!)
    .replace(SHORT_MONTH, (word) => SHORT_MONTHS.get(word)!)
    .replace(/\b([1-4])(?:st|nd|rd|th) quarter\b|\bquarter ([1-4])\b/g, "q$1$2")
    .replace(/\bquarter (one|two|three|four)\b/g, (_, word: string) => `q${QUARTER_WORDS[word]}`)
    .replace(
      new RegExp(`\\b(${M}(?: ${D}${ORD}?)?|q[1-4]) (?:of )?(?:this|the current) year\\b`, "g"),
      `$1 ${thisYear}`,
    )
    .replace(/\bthe (q[1-4])\b/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
const QUARTER_WORDS: Readonly<Record<string, number>> = { one: 1, two: 2, three: 3, four: 4 };

/**
 * Whatever is left of a time once everything below is understood. One of these is enough to say the
 * figures don't cover it: "the last 7 days", "since Monday" and "the week of the launch" are all real
 * times, only none that a saved figure is for.
 */
const TIME_LEFT = new RegExp(
  `\\b(?:${[
    WEEKDAY,
    "(?:mon|tues?|thu(?:rs?)?|fri)(?= |$)",
    "(?:on|last|next|this|since|by|until) (?:wed|sat|sun)(?= |$)",
    MONTH_NAMES.filter((name) => name !== "may").join("|"),
    "yesterday|tomorrow|tonight|today|(?:mornings?|afternoons?|evenings?|nights?|overnight|noon|midnight)",
    "(?:minute|hour|day|week|weekend|month|quarter|year|season|semester|trimester|sprint|decade|century)s?",
    "fortnight|fiscal|(?:mid|early|late) (?=~)",
    "spring|summer|autumn|winter|(?:in|over|during|this|last|next|the|since|for|of|all|whole|entire|every|each|past) fall",
    "holidays?|christmas|xmas|easter|thanksgiving|halloween|black friday|cyber monday|valentine's|new year's",
    "ago|earlier|later|recent|recently|lately|previous|previously|prior|historically|usually|typically|normally",
    "before|after|until|till|since|during|between|within|upcoming|future|ever|lifetime|back then",
    "(?:all|last|next|same|first|every|each|over|this) time",
    "(?:every|each|per) (?=~)|daily|weekly|monthly|quarterly|yearly|annual|annually",
    // A month's own name was understood, but not the word that changes which part or which year.
    `(?:last|next|past|every|each|coming|following|by|half|midway|end|rest|part|start|beginning|middle|most|bulk|remainder|turn|close|top)(?: (?:of|in|into|through|the|this))* (?=~)`,
    "(?<=~ )(?:one|and a half)",
    "(?:and|or|versus|vs|than|against|to|from|with) (?:the )?(?:last|next|previous)(?= one\\b|$)",
    NUMBER_WORD,
    "w\\d+|\\d+(?:st|nd|rd|th|s)?",
  ].join("|")})(?![a-z0-9'])`,
  "g",
);
/** "When we opened", said before or after the question itself. */
const WHEN_WE =
  /(?<=[a-z#~] )\bwhen (?:we|i|you|they|he|she|it|the|our|my)\b|^when (?:we|i|you|they|he|she|it|the|our|my) .*\b(?:how|what|did|were|was)\b/;

interface Reading {
  readonly rest: string;
  readonly spans: ReadonlyArray<Span | "other">;
}
const read = (words: string, today: string): Reading => {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const day = Number(today.slice(8, 10));
  const quarter = Math.ceil(month / 3);
  const monthOf = (name: string | undefined) =>
    MONTH_NAMES.indexOf(name as (typeof MONTH_NAMES)[number]) + 1;
  const inYear = (said: string | undefined) => said === undefined || Number(said) === year;
  const onDay = (y: string | undefined, m: number, d: string | undefined): Span | "other" =>
    inYear(y) && m === month && Number(d) === day ? "day" : "other";
  const inMonth = (y: string | undefined, m: number): Span | "other" =>
    inYear(y) && m === month ? "month" : "other";
  type Rule = readonly [
    source: string,
    span: (...groups: ReadonlyArray<string | undefined>) => Span | "other" | null,
  ];
  /** Longest first. Each takes its words away, so no part of a date is read a second time. */
  const rules: ReadonlyArray<Rule> = [
    // An amount to reach is not a year or a day: "will we hit 2000".
    [
      `(?:hit|hitting|reach|reaching|target of|goal of|target is|goal is) (?:\\d+(?: \\d{3})*|(?:a )?${NUMBER_WORD}(?: ${NUMBER_WORD})*)(?: ?k| percent| thousand| million)?(?! ?(?:th|st|nd|rd|${UNIT.slice(1, -1)})s?\\b)`,
      () => null,
    ],
    ["\\d+ percent", () => null],
    [
      "(?:how many |the )?(?:days?|weeks?) (?:are |do we have |is )?(?:left|to go|remaining)",
      () => null,
    ],
    [
      "(?:as of (?:now|today|right now)|right now|at (?:the|this) moment|at present|so far)",
      () => null,
    ],
    // The week of something, or the one somebody means, is a week only they can place.
    [
      `the ${UNIT} (?:(?:that|when|where|we|i|you|they|he|she|it|after|before|ending|starting|beginning) |of (?!(?:the )?(?:${M}|${D}${ORD}|q[1-4]|${Y})\\b))`,
      () => "other",
    ],
    [`(?:that|those|these|same) ${UNIT}s?`, () => "other"],
    [
      `(?:since|from) (?:the )?(?:start|beginning) of (?:the|this|our) ${UNIT}`,
      (unit) => unit as Span,
    ],
    [
      `(?:by|before|until|through|to) (?:the )?end of (?:the|this|our) ${UNIT}`,
      (unit) => unit as Span,
    ],
    // All of a month still running, said by its first day.
    [
      `(?:since|from) (?:the )?(?:start|beginning|1st) of ${M}(?: (?:of )?${Y})?`,
      (m, y) => inMonth(y, monthOf(m)),
    ],
    [`since ${M} (?:the )?1(?:st)?(?: (?:of )?${Y})?`, (m, y) => inMonth(y, monthOf(m))],
    ["(?:since|from) the 1st(?: of (?:the|this) month)?", () => "month"],
    ["(?:through|up to|up until|until|till) (?:today|now)", () => null],
    [`${PREP}${Y} ${MM} ${D}`, (y, m, d) => onDay(y, Number(m), d)],
    [`${PREP}${MM} ${D} ${Y}`, (m, d, y) => onDay(y, Number(m), d)],
    [`(?:on|for|since|from) ${MM} ${D}`, (m, d) => onDay(undefined, Number(m), d)],
    [`${PREP}${M} (?:the )?${D}${ORD}?(?: (?:of )?${Y})?`, (m, d, y) => onDay(y, monthOf(m), d)],
    [
      `${PREP}(?:the )?${D}${ORD}?(?: of)? ${M}(?: (?:of )?${Y})?`,
      (d, m, y) => onDay(y, monthOf(m), d),
    ],
    [
      `(?:on|for) the ${D}${ORD}(?! (?:${UNIT.slice(1, -1)}|weekend)\\b)(?: of (?:the|this) month)?`,
      (d) => onDay(undefined, month, d),
    ],
    [
      `${PREP}(?:this )?q([1-4])(?: (?:of )?${Y})?`,
      (q, y) => (inYear(y) && Number(q) === quarter ? "quarter" : "other"),
    ],
    [`${PREP}${Y} q([1-4])`, (y, q) => (inYear(y) && Number(q) === quarter ? "quarter" : "other")],
    [`${PREP}${Y} (0[1-9]|1[0-2])`, (y, m) => inMonth(y, Number(m))],
    [`${PREP}(?:this |the month of )?${M}(?: (?:of )?${Y})`, (m, y) => inMonth(y, monthOf(m))],
    [
      `${PREP}(?:this |the month of )?(${MONTH_NAMES.filter((name) => name !== "may").join("|")})(?:'s)?`,
      (m) => inMonth(undefined, monthOf(m)),
    ],
    // Last May and next May are other years. "By May" stops before it.
    ["(?:last|next|past|previous|coming|by|until|before|after|early|late|mid) may", () => "other"],
    // "How many May sign-ups", and not "how many may we expect".
    [
      "(?<=\\b(?:many|much|our|total|all) )may(?= (?!(?:i|we|you|they|he|she|it|be|have|not|also|still|need)\\b)[a-z#])",
      () => inMonth(undefined, 5),
    ],
    // "May we" asks for leave. It is the month after a word that leads into one, or at the end.
    [
      "(?:in|for|during|since|from|to|through|of|and|or|this|the) may(?:'s)?",
      () => inMonth(undefined, 5),
    ],
    ["(?<=[a-z#~] )may$", () => inMonth(undefined, 5)],
    [`${PREP}${Y}`, (y) => (inYear(y) ? "year" : "other")],
    [`${PREP}(?:the )?${UNIT} to date`, (unit) => unit as Span],
    [`${PREP}today`, () => "day"],
    // "The first month" and "the other week" keep their word in between and stay unread.
    [`${PREP}${THIS} ${UNIT}(?:'s)?`, (unit) => unit as Span],
    [
      "(?<!average )(daily|weekly|monthly|quarterly|yearly|annual) (?=[a-z#])",
      (often) =>
        (({ daily: "day", weekly: "week", monthly: "month", quarterly: "quarter" }) as const)[
          often as "daily"
        ] ?? "year",
    ],
  ];

  const spans: Array<Span | "other"> = [];
  let rest = evenOut(words, year);
  const startsToday = /^today\b(?!'s)/.test(rest);
  if (startsToday) rest = rest.replace(/^today\b/, GAP);
  for (const [source, spanOf] of rules)
    rest = rest
      .replace(all(source), (...args: ReadonlyArray<unknown>) => {
        const span = spanOf(...(args.slice(1) as ReadonlyArray<string | undefined>));
        if (span !== null) spans.push(span);
        return span === null ? " " : GAP;
      })
      .replace(/\s+/g, " ")
      .trim();
  rest = rest.replace(TIME_LEFT, () => {
    spans.push("other");
    return GAP;
  });
  if (WHEN_WE.test(rest)) spans.push("other");
  // "Today, how is the month going?" only starts with the day.
  if (startsToday && spans.length === 0) spans.push("day");
  return { rest: rest.replace(/\s+/g, " ").trim(), spans };
};

/**
 * The stretch of time a question names. It has to be understood to its last word: a time that is
 * over, still to come, only part of a month, or two at once is "other", and so is one in words
 * this doesn't know. Null when it names none.
 */
export const spanSaid = (words: string, today: string): SaidSpan => {
  const spans = new Set(read(words, today).spans);
  return spans.size > 1 ? "other" : ([...spans][0] ?? null);
};

/** Leaves only what was asked, so "for this week" or "for March 2027" isn't taken for a split. */
export const withoutSpan = (words: string, today: string): string =>
  read(words, today)
    .rest.replace(
      /\b(?:(?:in|for|during|since|from|on|by|to|the|of|and|last|next|past|first) ){1,6}(?=~)/g,
      " ",
    )
    .replace(/[~#]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
