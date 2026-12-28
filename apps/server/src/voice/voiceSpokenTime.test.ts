import { assert, describe, it } from "@effect/vitest";

import { spokenForm } from "./voiceNamedFigures.ts";
import { spanSaid, withoutSpan, type SaidSpan } from "./voiceSpokenTime.ts";

// Tuesday, March 9, 2027.
const TODAY = "2027-03-09";
const heard = (question: string, today = TODAY) => spanSaid(spokenForm(question), today);

const UNDERSTOOD: ReadonlyArray<readonly [Exclude<SaidSpan, "other">, ReadonlyArray<string>]> = [
  [
    null,
    [
      "How many sign-ups do we have?",
      "How many sign-ups so far?",
      "How many sign-ups right now?",
      "How many sign-ups do we have as of today?",
      "May I see our sign-ups?",
      "How many days left?",
      "Will we hit 2000 sign-ups?",
      "Are we going to reach fifty thousand?",
      "How many first-time clients signed up?",
      "How many sign-ups marched in?",
    ],
  ],
  [
    "month",
    [
      "How many sign-ups this month?",
      "How many sign-ups for the month so far?",
      "How is our month going?",
      "How many sign-ups month to date?",
      "How many sign-ups in the whole month?",
      "Today, how many sign-ups do we have this month?",
      "How many sign-ups since the start of the month?",
      "How many sign-ups by the end of the month?",
      "How many days left this month?",
      "How many sign-ups in March?",
      "How many sign-ups since March?",
      "How many sign-ups this March?",
      "How many March sign-ups?",
      "How many sign-ups in Mar?",
      "How many sign-ups in the month of March?",
      "How many sign-ups in March this year?",
      "How many sign-ups in March of this year?",
      "How many sign-ups in March 2027?",
      "How many sign-ups in March of 2027?",
      "How many sign-ups in 2027-03?",
      "What is our monthly goal?",
      "What are this month's numbers?",
      "What are this months numbers?",
      "What were March's sign-ups?",
      "How many sign-ups this calendar month?",
      "How many sign-ups since the start of March?",
      "How many sign-ups have we had since the first of the month?",
      "How many sign-ups have we had since March 1st?",
      "How many sign-ups this month through today?",
      "How many sign-ups MTD?",
    ],
  ],
  [
    "day",
    [
      "How many sign-ups today?",
      "Today, how many sign-ups?",
      "How many of today's sign-ups?",
      "What were todays sign-ups?",
      "What are today's numbers?",
      "How many sign-ups on March 9?",
      "How many sign-ups on March ninth?",
      "How many sign-ups on the ninth?",
      "How many sign-ups on the 9th of March?",
      "How many sign-ups on 9 March 2027?",
      "How many sign-ups on 2027-03-09?",
      "How many sign-ups on 3/9/2027?",
      "How many sign-ups on 3/9?",
    ],
  ],
  ["week", ["How many sign-ups this week?", "How is our week?", "What is the weekly target?"]],
  [
    "quarter",
    [
      "How many sign-ups this quarter?",
      "How many sign-ups in Q1?",
      "How many sign-ups in the first quarter?",
      "How many sign-ups in the first quarter of 2027?",
      "How many sign-ups in Q1 this year?",
      "How many sign-ups quarter to date?",
    ],
  ],
  [
    "year",
    [
      "How many sign-ups this year?",
      "How many sign-ups year to date?",
      "How many sign-ups do we have YTD?",
      "How many sign-ups in 2027?",
      "How many sign-ups since the beginning of the year?",
      "What is our annual goal?",
    ],
  ],
];

const NOT_COVERED = [
  // Another year, month or day.
  "in March 2026",
  "in March of 2026",
  "in March last year",
  "in March 2028",
  "last March",
  "in 2026-03",
  "in 2026",
  "in Q1 2026",
  "in the first quarter of 2026",
  "in the second quarter",
  "in February",
  "in Feb",
  "in May",
  "this May",
  "on March 1",
  "on March 1st",
  "on March first",
  "on March twenty first",
  "on the first",
  "on the first of March",
  "on the 1st",
  "on March 1, 2027",
  "on March 9, 2026",
  "on 2027-03-01",
  "on 3/1/2027",
  "on 3/1",
  "on Monday",
  "on Mondays",
  "on Friday this week",
  "since Monday",
  "yesterday",
  "tomorrow",
  "last week",
  "last night",
  "next month",
  "2027-W09",
  "in week 9",
  "the other day",
  "that week",
  "the week of March 1",
  "the week of the launch",
  "the week we launched",
  "in the month before",
  // Part of a time, or a rolling one.
  "in the last 7 days",
  "in the last seven days",
  "in the past month",
  "in the past few weeks",
  "in the last hour",
  "in the first two weeks of March",
  "in the first week of March",
  "in the first half of the month",
  "in the first half of March",
  "at the start of March",
  "in mid March",
  "in early March",
  "in late March",
  "later this month",
  "earlier this month",
  "over the weekend",
  "this morning",
  "tonight",
  "all summer",
  "this month and last",
  "this month versus last",
  "since February 1st",
  "since the first of February",
  "a day",
  "per week",
  "every month",
  "each day in March",
  // Two at once.
  "from February to March 2027",
  "on March 9 and in February",
  "in March and today",
  "this month and today",
  "this month and last month",
  "this week and this month",
  "in March 2026 and March 2027",
  "from March to April",
  "from March 9 to March 15",
  "from March 1 to 9",
  "between February and March",
  "in February and March",
  "before March",
  "by March",
  "until March",
  // No fixed time, or only one a person could place.
  "since we opened",
  "since the launch",
  "before the launch",
  "after Easter",
  "during the holidays",
  "last summer",
  "in the spring",
  "over Christmas",
  "two years ago",
  "recently",
  "lately",
  "ever",
  "of all time",
  "last time",
  "back then",
  "when we opened",
  "in total last year",
  "for fiscal 2027",
];

describe("the time a question names", () => {
  it.each(UNDERSTOOD.flatMap(([span, asked]) => asked.map((question) => ({ question, span }))))(
    "hears $span in: $question",
    ({ question, span }) => assert.strictEqual(heard(question), span),
  );

  it.each(NOT_COVERED)("knows no saved figure covers: %s", (time) => {
    assert.strictEqual(heard(`How many sign-ups ${time}?`), "other");
    assert.strictEqual(heard(`How are our business figures ${time}?`), "other");
  });

  it.each([
    "What were yesterday's sign-ups?",
    "What were yesterdays sign-ups?",
    "What were last week's sign-ups?",
    "What were last month's sign-ups?",
    "What were last year's sign-ups?",
    "What were February's sign-ups?",
    "What were 2026's sign-ups?",
    "What were the last two weeks' sign-ups?",
    "When we opened, how many sign-ups did we get?",
    "How many May sign-ups did we get?",
  ])("hears a time wherever it stands: %s", (question) => {
    assert.strictEqual(heard(question), "other");
  });

  it("reads a long run of small words quickly", () => {
    const long = `how many inquiries ${"in ".repeat(8000)}ok`;
    const start = performance.now();
    spanSaid(long, TODAY);
    withoutSpan(long, TODAY);
    assert.isBelow(performance.now() - start, 1000);
  });

  it("knows May the month from may the word", () => {
    const may = "2027-05-04";
    assert.strictEqual(heard("How many sign-ups in May?", may), "month");
    assert.strictEqual(heard("How many sign-ups on May 4?", may), "day");
    assert.strictEqual(heard("How many sign-ups in May 2026?", may), "other");
    assert.strictEqual(heard("How many May sign-ups did we get?", may), "month");
    for (const other of ["last May", "next May", "by May", "before May"])
      assert.strictEqual(heard(`How many sign-ups ${other}?`, may), "other", other);
    assert.isNull(heard("How many sign-ups may we expect?", may));
  });

  it("leaves only what was asked besides the time", () => {
    const left = (words: string) => withoutSpan(spokenForm(words), TODAY);
    for (const time of [
      "And in March 2026?",
      "in the last 7 days",
      "since Monday",
      "for this week",
    ])
      assert.strictEqual(left(time.replace(/^And /, "")), "", time);
    assert.strictEqual(left("sign-ups from Google in March 2027"), "sign ups from google");
  });
});
