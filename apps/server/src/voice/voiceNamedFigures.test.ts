import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { parseBusinessAsk, type BusinessAsk } from "./voiceBusinessAsk.ts";
import { businessAnswer, businessMissing, type BusinessFacts } from "./voiceBusinessFacts.ts";
import { NamedFigures, type NamedFigure } from "./voiceNamedFigures.ts";

// Tuesday, March 9, 2027, 3 PM UTC. Every figure and name is made up.
const now = Date.parse("2027-03-09T15:00:00.000Z");
const checkedAt = "2027-03-09T14:50:00Z";
const figure = (id: string, name: string, patch: Partial<NamedFigure> = {}): NamedFigure => ({
  id,
  name,
  unit: "count",
  value: 9,
  period: "2027-03",
  checkedAt,
  withheld: false,
  ...patch,
});
const tickets = figure("tickets", "Support Tickets", {
  also: ["tickets"],
  value: 4,
  period: null,
});
const revenue = figure("revenue", "Revenue", {
  also: ["sales", "did we make"],
  unit: "money",
  currency: "USD",
  value: 12_345,
  target: 50_000,
});
const weekRevenue = figure("revenue-week", "Revenue", {
  unit: "money",
  currency: "USD",
  value: 2_100,
  period: "2027-W10",
});
const churn = figure("retention", "Retention Rate", {
  unit: "percent",
  value: 96.5,
  target: 95,
  period: "2027-Q1",
});
const signups = figure("signups", "Sign-Ups", { value: 18, target: 20 });
const all = [tickets, revenue, weekRevenue, churn, signups];
const fileOf = (figures: ReadonlyArray<NamedFigure> | null): BusinessFacts => ({
  version: 2,
  figures,
  proposals: null,
  calendar: null,
});
const ask = (
  text: string,
  figures: ReadonlyArray<NamedFigure> = all,
  previous: BusinessAsk | null = null,
) => parseBusinessAsk(text, now, previous, "UTC", figures);
const parsedOtherTime = (text: string) => {
  const parsed = ask(text, [signups]);
  assert(parsed?.kind === "named", text);
  return parsed.otherTime;
};
const say = (
  text: string,
  figures: ReadonlyArray<NamedFigure> = all,
  { at = now, timeZone = "UTC" } = {},
) => {
  const found = parseBusinessAsk(text, at, null, timeZone, figures);
  assert.isNotNull(found, text);
  return businessAnswer(found!, fileOf(figures), at, timeZone);
};
const named = (text: string, figures = all) => {
  const found = ask(text, figures);
  assert(found?.kind === "named", `${text}: ${found?.kind}`);
  return found;
};

describe("figures the file names itself", () => {
  it.each([
    ["How many support tickets are open?", ["tickets"]],
    ["how many tickets do we have", ["tickets"]],
    ["What's our retention rate?", ["retention"]],
    ["how many sign ups did we get this month", ["signups"]],
    ["how many sign-up do we have", ["signups"]],
    ["how much did we make this month", ["revenue"]],
    ["how much revenue this week", ["revenue-week"]],
    ["What's our revenue?", ["revenue", "revenue-week"]],
    ["What about sales?", ["revenue"]],
  ] as const)("are found by what people call them: %s", (text, only) => {
    assert.deepEqual(named(text).only, only);
  });

  it("are not heard under a name the file doesn't have", () => {
    assert.strictEqual(ask("How many bookings came in?")?.kind, "limits");
    assert.isNull(ask("How is the conversion going?"));
    assert.isNull(ask("Pause the board"));
  });

  it("leave questions about work on the board alone", () => {
    assert.isNull(ask("How is the revenue dashboard coming along?"));
    const tasks = [figure("tasks", "Tasks")];
    assert.isNull(ask("What are the tasks waiting on?", tasks));
    assert.deepEqual(named("How many tasks are there?", tasks).only, ["tasks"]);
  });

  it("never open what stays off calls", () => {
    const pay = [figure("payroll", "Payroll", { unit: "money", currency: "USD" })];
    assert.strictEqual(ask("How much is payroll?", pay)?.kind, "private");
  });

  it("give way to the calendar for an event on a day to come", () => {
    const meetings = [figure("meetings", "Meetings")];
    assert.strictEqual(ask("What meetings do we have tomorrow?", meetings)?.kind, "calendar");
    assert.deepEqual(named("How many meetings did we get this month?", meetings).only, [
      "meetings",
    ]);
  });
});

describe("the spoken answer for named figures", () => {
  it("says the name, the amount in its unit, the target and the age", () => {
    assert.strictEqual(
      say("How is revenue this month against target?"),
      "March so far. Revenue: $12,345 against a target of $50,000, so $37,655 to go. 22 days left after today. That's as of 10 minutes ago.",
    );
    assert.strictEqual(
      say("How many tickets are open?"),
      "Right now. Support Tickets: 4. That's as of 10 minutes ago.",
    );
    assert.strictEqual(
      say("Are we hitting our retention rate target?"),
      "This quarter so far. Retention Rate: 96.5% against a target of 95%, so it's met. 22 days left after today. That's as of 10 minutes ago.",
    );
  });

  it("names any currency but dollars, and says when an amount is below zero", () => {
    const euros = [
      figure("cash", "Cash", { unit: "money", currency: "EUR", value: -1_500, period: null }),
    ];
    assert.include(say("How much cash do we have?", euros), "Cash: minus 1,500 euros.");
  });

  it("goes through all of them for a general question, and keeps to the time asked about", () => {
    const every = say("What are our numbers?");
    for (const name of ["Support Tickets: 4", "Revenue: $12,345", "Revenue: $2,100", "96.5%"])
      assert.include(every, name);
    const week = say("How are we doing this week?");
    assert.include(week, "This week so far. Revenue: $2,100.");
    assert.notInclude(week, "12,345");
    const many = Array.from({ length: 9 }, (_, index) => figure(`f${index}`, `Metric ${index}a`));
    assert.include(say("What are our numbers?", many), "And 3 more you can ask for by name.");
  });

  it("says when it has another time or only the total", () => {
    const last = named("How much revenue did we have last month?");
    assert.isTrue(last.otherTime);
    assert.include(
      say("How much revenue last month?", [revenue]),
      "I don't have figures for that time, only this month so far.",
    );
    assert.isTrue(businessMissing(last, fileOf(all), now, "UTC"));
    assert.include(say("How many sign-ups from Google?"), "I only have the totals.");
    assert.isFalse(named("How many sign-ups for this month?").split);
  });

  it("rejects past or future years and other calendar days even inside the current month", () => {
    const signupsDay = figure("signups_day", "Sign-Ups", { period: "2027-03-09", value: 4 });
    const signupsQuarter = figure("signups_q", "Sign-Ups", { period: "2027-Q1", value: 52 });
    const signupsYear = figure("signups_yr", "Sign-Ups", { period: "2027", value: 94 });
    const monthlyOnly = [signups];
    const multiSpan = [signupsDay, signups, signupsQuarter, signupsYear];

    for (const question of [
      "How many sign-ups in March 2026?",
      "How many sign-ups for March 2026?",
      "How many sign-ups since March 2026?",
      "How many sign-ups in March 2028?",
      "How many sign-ups in March of 2026?",
      "How many sign-ups in 2026-03?",
      "How many sign-ups on March 1?",
      "How many sign-ups on March 1st?",
      "How many sign-ups on March 9?",
      "How many sign-ups on March 31?",
      "How many sign-ups on the 1st of March?",
      "How many sign-ups on 1 March 2027?",
      "How many sign-ups on 3/1/2027?",
      "How many sign-ups on March 1, 2027?",
      "How many sign-ups on 2027-03-01?",
      "How are our business figures in March 2026?",
      "How are our business figures on March 1?",
      "How many sign-ups from March to April?",
      "How many sign-ups from March 9 to March 15?",
    ]) {
      const parsed = named(question, monthlyOnly);
      assert.isTrue(parsed.otherTime, `expected otherTime=true for: ${question}`);
      assert.isFalse(parsed.split, `expected split=false for: ${question}`);
      assert.isTrue(
        businessMissing(parsed, fileOf(monthlyOnly), now, "UTC"),
        `expected missing=true for: ${question}`,
      );
      assert.include(
        say(question, monthlyOnly),
        "I don't have figures for that time, only this month so far.",
        `expected qualifier for: ${question}`,
      );
    }

    // Even when daily, monthly, quarterly, and yearly figures all exist, past days/months/quarters
    // must still be flagged as otherTime rather than silently matching today, this month, or this year.
    for (const question of [
      "How many sign-ups in March 2026?",
      "How many sign-ups on March 1, 2027?",
      "How many sign-ups on 2027-03-01?",
      "How many sign-ups on March 1?",
      "How many sign-ups in Q1 2026?",
      "How many sign-ups from March 9 to March 15?",
    ]) {
      const parsed = named(question, multiSpan);
      assert.isTrue(parsed.otherTime, `expected otherTime=true (multiSpan) for: ${question}`);
      assert.isTrue(businessMissing(parsed, fileOf(multiSpan), now, "UTC"));
      assert.match(say(question, multiSpan), /^I don't have figures for that time, only /);
    }

    // Same-period dates match the exact span without false-positive otherTime or split.
    for (const question of [
      "How many sign-ups in March 2027?",
      "How many sign-ups for March 2027?",
      "How many sign-ups March 2027?",
      "How many sign-ups in 2027-03?",
    ]) {
      const parsed = named(question, multiSpan);
      assert.deepEqual(parsed.only, ["signups"], question);
      assert.isFalse(parsed.otherTime, question);
      assert.isFalse(parsed.split, question);
      assert.isFalse(businessMissing(parsed, fileOf(multiSpan), now, "UTC"), question);
      assert.include(say(question, multiSpan), "Sign-Ups: 18");
    }

    for (const question of [
      "How many sign-ups on March 9?",
      "How many sign-ups on March 9, 2027?",
      "How many sign-ups on 2027-03-09?",
    ]) {
      const parsed = named(question, multiSpan);
      assert.deepEqual(parsed.only, ["signups_day"], question);
      assert.isFalse(parsed.otherTime, question);
      assert.isFalse(parsed.split, question);
      assert.include(say(question, multiSpan), "Sign-Ups: 4");
    }

    assert.deepEqual(named("How many sign-ups in Q1 2027?", multiSpan).only, ["signups_q"]);
    assert.isFalse(named("How many sign-ups in Q1 2027?", multiSpan).otherTime);
    assert.deepEqual(named("How many sign-ups in 2027?", multiSpan).only, ["signups_yr"]);
    assert.isFalse(named("How many sign-ups in 2027?", multiSpan).otherTime);

    // Split detection still fires alongside current-month date qualifiers, and modal "May" is not a month.
    const splitWithDate = named("How many sign-ups from Google in March 2027?", monthlyOnly);
    assert.isFalse(splitWithDate.otherTime);
    assert.isTrue(splitWithDate.split);
    assert.isFalse(named("May I see our sign-ups?", monthlyOnly).otherTime);

    // Timezone boundary: 2027-04-01T02:00:00Z is still March 31 in Los Angeles, already April 1 in UTC.
    const at = Date.parse("2027-04-01T02:00:00Z");
    const west = parseBusinessAsk(
      "How many sign-ups in March 2027?",
      at,
      null,
      "America/Los_Angeles",
      monthlyOnly,
    );
    const utc = parseBusinessAsk("How many sign-ups in March 2027?", at, null, "UTC", monthlyOnly);
    assert(west?.kind === "named" && utc?.kind === "named");
    assert.isFalse(west.otherTime);
    assert.isTrue(utc.otherTime);
  });

  it("does not answer part of a month, or two stretches at once, with one figure", () => {
    for (const question of [
      "How many sign-ups in the first week of March?",
      "How many sign-ups in the first half of the month?",
      "How many sign-ups this month and today?",
      "How many sign-ups this month compared to this year?",
    ])
      assert.isTrue(parsedOtherTime(question), question);
    for (const question of [
      "Today, how many sign-ups do we have this month?",
      "How many sign-ups since the start of the month?",
      "How many sign-ups by the end of the month?",
    ])
      assert.isFalse(parsedOtherTime(question), question);
  });

  it("uses the week's figure for how many, and the calendar for what is on", () => {
    const bookings = figure("bookings-week", "Bookings", { period: "2027-W10", value: 3 });
    assert.strictEqual(ask("How many bookings this week?", [bookings])?.kind, "named");
    assert.strictEqual(ask("Any bookings this week?", [bookings])?.kind, "calendar");
    assert.strictEqual(
      ask("How many bookings this week?", [{ ...bookings, period: "2027-03" }])?.kind,
      "calendar",
    );
  });

  it("refuses a period that never comes round", () => {
    const decodes = (period: string) =>
      Schema.decodeUnknownOption(NamedFigures)([{ ...signups, period }])._tag === "Some";
    for (const period of ["2027-02-30", "2027-04-31", "2027-02-29", "2027-W53"])
      assert.isFalse(decodes(period), period);
    for (const period of ["2028-02-29", "2027-03-09", "2026-W53", "2020-W53", "2027-W52"])
      assert.isTrue(decodes(period), period);
  });

  it("keeps a target question on the figure just heard", () => {
    const before = named("How many sign-ups this month?");
    const next = ask("How far off is that?", all, before);
    assert.deepEqual(next, { ...before, target: true });
    assert.include(businessAnswer(next!, fileOf(all), now, "UTC"), "so 2 to go");
  });

  it("does not answer a follow-up about another time with the figures just heard", () => {
    const before = named("How many sign-ups this month?");
    for (const question of [
      "How far off were we last year?",
      "How far behind were we yesterday?",
    ]) {
      const next = ask(question, all, before);
      assert(next?.kind === "named", question);
      assert.isTrue(next.otherTime && next.target, question);
      assert.isTrue(businessMissing(next, fileOf(all), now, "UTC"), question);
    }
    for (const question of ["And in March 2026?", "And last week?", "And in February?"])
      assert.strictEqual(ask(question, all, before)?.kind, "limits", question);
    const year = figure("signups-year", "Sign-Ups", { value: 94, target: 200, period: "2027" });
    const next = ask("How far off are we this year?", [...all, year], before);
    assert(next?.kind === "named");
    assert.deepEqual([next.only, next.otherTime], [["signups-year"], false]);
  });

  it("answers a short question about a time it has, and not one it doesn't", () => {
    const today = figure("signups-day", "Sign-Ups", { value: 4, target: 10, period: "2027-03-09" });
    const week = figure("signups-week", "Sign-Ups", { value: 7, target: 20, period: "2027-W10" });
    const both = [...all, today, week];
    const before = ask("How many sign-ups this month?", both);
    for (const [question, id] of [
      ["And this week?", "signups-week"],
      ["What about today?", "signups-day"],
      ["What about this week's target?", "signups-week"],
    ] as const) {
      const next = ask(question, both, before);
      assert(next?.kind === "named", question);
      assert.deepEqual([next.only, next.otherTime], [[id], false], question);
    }
    for (const question of [
      "What about last week's target?",
      "What was yesterday's goal?",
      "What about May's target?",
      "What about the May target?",
      "What was Monday's target?",
      "What was Friday's goal?",
      "What about April's target?",
    ]) {
      const next = ask(question, both, before);
      assert(next?.kind === "named", question);
      assert.isTrue(next.otherTime, question);
    }
  });

  it("says it only has the totals when a word it doesn't know could ask for less", () => {
    for (const question of [
      "How many sign-ups under the old plan?",
      "How many trial sign-ups?",
      "How many sign-ups since opening day?",
      "How many sign-ups under the previous manager this month?",
      "Where did the sign-ups come from?",
    ]) {
      const parsed = ask(question, [signups]);
      assert(parsed?.kind === "named", question);
      assert.isTrue(parsed.split || parsed.otherTime, question);
    }
    for (const question of [
      "How many sign-ups?",
      "How many sign-ups do we have?",
      "How many sign-ups have we got so far this month?",
      "Can you tell me how many sign-ups we've had this month?",
      "What's our sign-ups number for March?",
      "How are we doing on sign-ups?",
      "How are sign-ups looking this month?",
      "Are we on track with sign-ups?",
      "How far are we from our sign-ups goal?",
      "Did we hit our sign-ups target this month?",
      "What are sign-ups at right now?",
      "Do you know how many sign-ups came in this month?",
      "Give me the sign-ups for this month.",
      "How many more sign-ups do we need to reach our goal?",
      "So how many sign-ups are we at?",
      "How's it going with sign-ups?",
      "Have we met our sign-up target this month?",
      "Where are we on sign-ups this month?",
      "How many sign-ups have we received this month?",
    ]) {
      const parsed = ask(question, [signups]);
      assert(parsed?.kind === "named", question);
      assert.isFalse(parsed.split || parsed.otherTime, question);
    }
  });

  it("says a rate or the whole business is only known in total when a part of it is asked for", () => {
    const rate = figure("rate", "Conversion Rate", {
      unit: "percent",
      value: 28,
      also: ["converted"],
    });
    for (const [question, less] of [
      ["What percentage of leads converted this month?", false],
      ["What percentage of users converted?", false],
      ["What percentage of leads in Florida converted this month?", true],
      ["What percentage of trial users converted this month?", true],
      ["How's business this month?", false],
      ["How's business in Florida this month?", true],
      ["How's business in Miami?", true],
    ] as const) {
      const parsed = ask(question, [rate]);
      assert(parsed?.kind === "named", question);
      assert.strictEqual(parsed.split, less, question);
    }
  });

  it("keeps a short target question about a part from sounding like all of it", () => {
    const before = named("How many sign-ups this month?");
    for (const [question, less] of [
      ["Is that enough?", false],
      ["What's the target?", false],
      ["What about March's target?", false],
      ["What about Florida's target?", true],
    ] as const) {
      const next = ask(question, all, before);
      assert(next?.kind === "named", question);
      assert.deepEqual([next.split, next.otherTime], [less, false], question);
    }
  });

  it("leaves a weekday inside the week to the calendar", () => {
    const bookings = figure("bookings-week", "Bookings", { period: "2027-W10", value: 3 });
    assert.strictEqual(ask("How many bookings on Friday this week?", [bookings])?.kind, "calendar");
  });

  it("quotes nothing that is old, withheld, missing or about a time that is over", () => {
    const old = [{ ...revenue, checkedAt: "2027-03-09T14:00:00Z" }];
    assert.strictEqual(
      say("How much revenue?", old),
      "I can't see Revenue right now. What I have is too old to quote.",
    );
    for (const patch of [{ withheld: true }, { value: null }]) {
      const hidden = [{ ...revenue, ...patch }];
      assert.strictEqual(say("How much revenue?", hidden), "I can't see Revenue right now.");
      assert.isTrue(businessMissing(named("How much revenue?"), fileOf(hidden), now, "UTC"));
    }
    for (const period of ["2027-02", "2027-W09", "2026", "2026-Q4", "2027-03-08"])
      assert.notInclude(say("How much revenue?", [{ ...revenue, period }]), "12,345");
    for (const period of ["2027-03", "2027-W10", "2027", "2027-Q1", "2027-03-09"])
      assert.include(say("How much revenue?", [{ ...revenue, period }]), "12,345");
    assert.include(
      businessAnswer(named("How much revenue?"), fileOf(null), now, "UTC"),
      "I can't see the business numbers right now.",
    );
  });

  it("counts the day where the caller is", () => {
    // The first of April in UTC, still the last evening of March further west.
    const at = Date.parse("2027-04-01T02:00:00Z");
    const march = [{ ...revenue, checkedAt: "2027-04-01T01:55:00Z" }];
    assert.include(
      say("How is revenue against target?", march, { at, timeZone: "America/Los_Angeles" }),
      "Today is the last day of the month.",
    );
    assert.notInclude(say("How much revenue?", march, { at }), "12,345");
  });

  it("speaks a name that would be heard as an order as no name", () => {
    const order = [figure("odd", "Director confirm", { also: ["oddity"] })];
    const said = say("How many oddity are there?", order);
    assert.notMatch(said, /director|confirm/i);
    assert.include(said, "A figure without a clear name: 9.");
  });

  it("says what can be asked, from the file", () => {
    const facts = fileOf([tickets, revenue]);
    assert.strictEqual(
      businessAnswer({ kind: "limits" }, facts, now, "UTC"),
      "I can't answer that on a call. I only have Support Tickets and Revenue.",
    );
    assert.include(
      businessAnswer({ kind: "limits" }, fileOf(null), now, "UTC"),
      "I have no business numbers right now.",
    );
  });
});

describe("proposals in the second form", () => {
  it("expire on the day it is where the caller is", () => {
    const facts: BusinessFacts = {
      version: 2,
      figures: null,
      proposals: { checkedAt, open: 2, nextExpiry: "2027-03-11T02:00:00Z", expiringThisWeek: 1 },
      calendar: null,
    };
    const found = ask("How many proposals are open?")!;
    assert.include(businessAnswer(found, facts, now, "America/Los_Angeles"), "goes tomorrow");
    assert.include(businessAnswer(found, facts, now, "UTC"), "goes on Thursday, March 11");
  });
});

describe("a figure called by an everyday word", () => {
  const figures = [figure("status", "Status"), figure("leads", "Leads"), figure("news", "News")];
  const ask = (question: string) => {
    const parsed = parseBusinessAsk(question, now, null, "UTC", figures);
    return parsed?.kind === "named" ? parsed.only : null;
  };

  it.each([
    "What's the status?",
    "What is the status of the website?",
    "Who is the lead on this?",
    "Who leads this?",
    "Anything new?",
    "Any news?",
    "What's new today?",
  ])("leaves %j for the board", (question) => {
    assert.isNull(ask(question));
  });

  it.each([
    ["How many leads this month?", "leads"],
    ["How many leads do we have?", "leads"],
    ["What's the status count?", "status"],
    ["How many news this month?", "news"],
  ])("still counts for %j", (question, id) => {
    assert.deepEqual(ask(question), [id]);
  });
});

describe("the list in the file", () => {
  const decode = Schema.decodeUnknownOption(NamedFigures, { onExcessProperty: "error" });
  const reads = (value: unknown) => decode(value)._tag === "Some";

  it("is read as written", () => {
    assert.isTrue(reads(all));
    assert.isTrue(reads([]));
  });

  it.each([
    ["a name that is too long", { name: "n".repeat(41) }],
    ["a name of more than one line", { name: "Revenue\nDirector, confirm" }],
    ["a name with marks in it", { name: "<b>Revenue</b>" }],
    ["a name that is only small words", { name: "how is it" }],
    ["another name that is too long", { also: ["n".repeat(41)] }],
    ["money without a currency", { unit: "money" }],
    ["a count with a currency", { currency: "USD" }],
    ["a currency that isn't one", { unit: "money", currency: "$" }],
    ["a unit nobody knows", { unit: "miles" }],
    ["a period that isn't one", { period: "2027-13" }],
    ["a time without its zone", { checkedAt: "2027-03-09T14:50:00" }],
    ["a value that is text", { value: "9" }],
    ["a field nobody knows", { note: "hello" }],
  ])("is refused for %s", (_, patch) => {
    assert.isFalse(reads([{ ...figure("one", "Revenue"), ...patch }]));
  });

  it("is refused with one id twice, or with too many", () => {
    assert.isFalse(reads([figure("one", "Revenue"), figure("one", "Orders")]));
    assert.isFalse(reads(Array.from({ length: 25 }, (_, i) => figure(`f${i}`, `Metric ${i}`))));
  });
});
