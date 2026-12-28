import { assert, describe, it } from "@effect/vitest";

import { parseAhead, parseBusinessAsk, type BusinessAsk } from "./voiceBusinessAsk.ts";

// Tuesday, March 9, 2027, 10:00 in the morning Eastern.
const now = Date.parse("2027-03-09T15:00:00.000Z");
const ask = (text: string, previous: BusinessAsk | null = null) =>
  parseBusinessAsk(text, now, previous, "America/New_York");
const figures = (text: string, previous: BusinessAsk | null = null) => {
  const found = ask(text, previous);
  assert(found?.kind === "figures", `${text}: ${found?.kind}`);
  return found;
};

describe("questions about the month", () => {
  it.each([
    ["How many bookings do we have this month?", ["bookings"]],
    ["Director, how many weddings did we book this month?", ["bookings"]],
    ["What's our revenue so far?", ["cash"]],
    ["How much cash have we collected", ["cash"]],
    ["how much money did we make this month", ["cash"]],
    ["How many inquiries came in?", ["inquiries"]],
    ["how many new leads did we get", ["inquiries"]],
    ["What's the conversion rate?", ["conversion"]],
    ["how are bookings and cash against target", ["bookings", "cash"]],
    ["How's business?", []],
    ["What are the numbers?", []],
    ["are we on track for the month", []],
    ["are we going to hit our target", []],
  ] as const)("reads %s", (text, only) => {
    assert.deepEqual(figures(text).only, only);
  });

  it("marks what the figures do not cover", () => {
    assert.isTrue(figures("How many bookings did we get last month?").otherTime);
    assert.isTrue(figures("How many bookings did we get today?").otherTime);
    assert.isTrue(figures("how much cash did we collect in January").otherTime);
    assert.isFalse(figures("how much cash did we collect in March").otherTime);
    assert.isTrue(figures("how much cash did we collect in March 2026").otherTime);
    assert.isTrue(figures("how much cash did we collect on March 1").otherTime);
    assert.isTrue(figures("how much cash did we collect this month and today").otherTime);
    assert.isTrue(figures("how much cash did we collect the first week of March").otherTime);
    assert.isFalse(figures("how much cash did we collect in March 2027").otherTime);
    assert.isFalse(figures("how much cash did we collect in March 2027").split);
    assert.isTrue(figures("How many inquiries from Google this month?").split);
    assert.isTrue(figures("What's our latest booking?").split);
    assert.isFalse(figures("How many inquiries came in this month?").split);
    assert.isTrue(figures("How far are bookings behind target?").target);
  });

  it.each([
    "How is the booking page coming along?",
    "What's the status of the cash report?",
    "Which agent is working on inquiries?",
    "Did we fix the conversion tracking bug?",
    "How many bookings should we aim for?",
    "How can we get more leads?",
    "Pause the board",
    "Add a job to chase revenue",
    "Send the inquiries to Robin",
    "What did we decide about sales?",
    "Who leads the project?",
    "yes",
    "confirm",
    "What's blocked?",
    "How are things going?",
    "What do we have left to do today?",
    "What's happening today?",
    "What do we have running today?",
    "What does the new header look like?",
    "How long do you estimate it takes?",
  ])("leaves %s alone", (text) => {
    assert.isNull(ask(text));
  });
});

describe("client proposals and what stays off calls", () => {
  it("reads proposals", () => {
    assert.deepEqual(ask("How many proposals are open?"), { kind: "proposals", expiryOnly: false });
    assert.deepEqual(ask("When does the next proposal expire?"), {
      kind: "proposals",
      expiryOnly: true,
    });
    assert.isNull(ask("What does the proposal for the header say?"));
  });

  it.each([
    "How much do we owe the crew?",
    "What's the payroll this month?",
    "How much is in the bank?",
    "What's my credit card balance?",
    "What's Sarah's phone number?",
    "What's the portal password?",
  ])("has nothing for %s", (text) => {
    assert.deepEqual(ask(text), { kind: "private" });
  });
});

describe("questions about the calendar", () => {
  const days = (text: string, previous: BusinessAsk | null = null) => {
    const found = ask(text, previous);
    assert(found?.kind === "calendar", `${text}: ${found?.kind}`);
    return found;
  };

  it.each([
    ["What's on my calendar tomorrow?", "2027-03-10", "2027-03-10", "tomorrow"],
    ["What do I have today?", "2027-03-09", "2027-03-09", "today"],
    ["Am I free Friday afternoon?", "2027-03-12", "2027-03-12", "on Friday afternoon, March 12"],
    ["Any bookings tomorrow?", "2027-03-10", "2027-03-10", "tomorrow"],
    ["Do we have any shoots this weekend?", "2027-03-13", "2027-03-14", "this weekend"],
    ["What's on the schedule next week?", "2027-03-15", "2027-03-21", "next week"],
    ["Any meetings next Friday?", "2027-03-19", "2027-03-19", "on Friday, March 19"],
    ["Anything on the books on March 20th?", "2027-03-20", "2027-03-20", "on Saturday, March 20"],
    ["Any weddings the 5th?", "2027-04-05", "2027-04-05", "on Monday, April 5"],
    ["Any weddings in January?", "2028-01-01", "2028-01-31", "in January"],
  ])("reads %s", (text, from, to, label) => {
    const found = days(text).days;
    assert.equal(found?.from, from);
    assert.equal(found?.to, to);
    assert.equal(found?.label, label);
  });

  it("knows a named entry, the next one, and a day gone by", () => {
    assert.isTrue(days("When's our next wedding?").next);
    assert.deepEqual(days("When is the Miller wedding?").title.length, 2);
    assert.isTrue(days("What was on my calendar yesterday?").past);
    assert.isTrue(days("Am I free tomorrow?").free);
  });

  it("never takes an order to change it", () => {
    for (const text of ["Put lunch on my calendar", "Can you move it to Friday on the calendar"])
      assert.deepEqual(ask(text), { kind: "calendar_change" });
    assert.isNull(ask("Open the calendar page"));
    assert.isNull(ask("How is the calendar sync job doing?"));
  });

  it("carries a short follow-up on, and only then", () => {
    const tomorrow = ask("What do I have tomorrow?");
    assert.equal(days("And Friday?", tomorrow).days?.from, "2027-03-12");
    assert.isNull(ask("And Friday?"));
    const cash = ask("How much cash did we collect?");
    assert.deepEqual(figures("What about bookings?", cash).only, ["bookings"]);
    assert.deepEqual(figures("How does that compare to target?", cash).only, ["cash"]);
    assert.deepEqual(figures("What's the target?", cash).only, ["cash"]);
    assert.isEmpty(figures("How is the month going against target?", cash).only);
    assert.isNull(ask("And send it to Robin", cash));
  });

  it("rejects a date that does not exist", () => {
    assert.isNull(parseAhead("february 30", now));
    assert.equal(parseAhead("in february", now)?.to, "2028-02-29");
  });
});

describe("what is the business and what is the board", () => {
  const calendar = ask("What's on my calendar today?");
  const cash = ask("How much cash did we collect?");
  const cases: ReadonlyArray<readonly [string, string | null, (BusinessAsk | null)?]> = [
    ["are we going to hit our goal on the gallery rollout", null],
    ["did we hit the goal", null],
    ["are we on pace to finish the portal this month", null],
    ["how many leads did the scout find", null],
    ["how many leads did we score today", null],
    ["did the inquiry autoresponder go out", null],
    ["did sales go up after the redesign", null],
    ["how much revenue did the SEO work bring in", null],
    ["how many open estimates need my approval", null],
    ["is the estimate open", null],
    ["are we free to deploy tomorrow", null],
    ["are we available to merge Friday", null],
    ["what's planned for next week", null],
    ["what's scheduled for tonight", null],
    ["what do we have today", null],
    ["what's coming up this week", null],
    ["any events failing today", null],
    ["check the calls today", null],
    ["what's the date tomorrow", null],
    ["do that tomorrow", null, calendar],
    ["have it ready by Friday", null, calendar],
    ["check again tomorrow", null, calendar],
    ["any chance we ship Friday", null, calendar],
    ["is Friday the deadline", null, calendar],
    ["how did we do this month", "figures"],
    ["what did we make this month", "figures cash"],
    ["how much came in this month", "figures cash"],
    ["how much has come in so far", "figures cash"],
    ["how much traffic came in this month", null],
    ["where are we at this month", "figures"],
    ["what's our total this month", "figures"],
    ["how many people reached out this month", "figures inquiries"],
    ["how many new couples inquired", "figures inquiries"],
    ["are we ahead or behind", "figures"],
    ["what's our booking target", "figures bookings"],
    ["what percent of leads are booking", "figures conversion"],
    ["do we have any estimates out", "proposals"],
    ["what's the status of our proposals", "proposals"],
    ["proposals expiring", "proposals"],
    ["what am I doing tomorrow", "calendar"],
    ["what's on my plate tomorrow", "calendar"],
    ["anything on the books for Saturday", "calendar"],
    ["and last month?", "limits", cash],
    ["is that net?", "limits", cash],
    ["which ones?", "limits", cash],
    ["what time?", "limits", calendar],
    ["and yesterday?", "limits", calendar],
    ["and Friday?", "calendar", calendar],
    ["Friday?", "calendar", calendar],
    ["what's our profit this month", "limits"],
    ["did the Miller proposal get signed", "limits"],
    ["how many weddings did we shoot last year", "limits"],
    ["what did we collect last year", "limits"],
    ["how much did the Smiths pay", "limits"],
    ["how much is the Miller proposal for", "limits"],
    ["what did we collect this month", "figures cash"],
    ["what are we at for the month", "figures"],
    ["where do we stand against goal", "figures"],
    ["run me through the month", "figures"],
    ["how much did the build pay off", null],
    ["how much did the refactor pay off", null],
    ["collect the logs", null],
    ["what did we collect from the logs", null],
    ["how much is the estimate off", null],
    ["how much did we pay for hosting", null],
    ["where do we stand", null],
    ["where do we stand on the rollout", null],
    ["what are we at on the migration", null],
    ["run me through the plan", null],
    ["run me through the month end job", null],
    ["is that net?", null],
    ["which ones?", null],
  ];
  it.each(cases.map(([text, expected, previous = null]) => ({ text, expected, previous })))(
    "$text: $expected",
    ({ text, expected, previous }) => {
      const found = ask(text, previous);
      const said =
        found === null
          ? null
          : [found.kind, ...(found.kind === "figures" ? found.only : [])].join(" ");
      assert.equal(said, expected);
    },
  );
});

describe("words that ask for less than the month's total", () => {
  const parsed = (text: string) => {
    const found = ask(text);
    assert(found?.kind === "figures", `${text}: ${found?.kind}`);
    return found.split || found.otherTime;
  };
  it.each([
    "How many bookings under the old package?",
    "How many bookings all summer?",
    "How much revenue on the weekend?",
    "What were yesterday's bookings?",
    "What were last week's inquiries?",
    "How's business in Florida this month?",
    "How's business in Miami?",
    "How is business with corporate clients?",
    "What percentage of leads in Florida converted this month?",
  ])("says so: %s", (question) => assert.isTrue(parsed(question)));
  it.each([
    "How many bookings do we have?",
    "How many bookings have we gotten this month?",
    "How many weddings did we book this month?",
    "How much revenue have we brought in so far?",
    "How much money did we make this month?",
    "What's our conversion rate?",
    "How many new leads came in this month?",
    "Can you tell me how many inquiries we got this month?",
    "How are bookings looking?",
    "Are we on track for our revenue target?",
    "Have we met our revenue target this month?",
    "Where are we on bookings this month?",
    "How many inquiries have we received this month?",
    "What percentage of leads converted this month?",
    "How's business?",
    "How's business going this month?",
    "How is our business doing against our targets?",
    "How are we doing this month?",
    "How are we doing against plan?",
    "How are things going this month?",
    "Where do we stand this month?",
    "Where are we this month?",
    "Walk me through the month.",
    "What are our monthly targets?",
    "How are the numbers looking?",
    "Are we ahead or behind?",
    "Are we hitting our sales goals?",
    "Did we meet our monthly target?",
    "Are we on pace?",
  ])("answers plainly: %s", (question) => assert.isFalse(parsed(question)));
});
