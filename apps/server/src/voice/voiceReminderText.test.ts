import { describe, expect, it } from "vite-plus/test";

import { asksToRemind, continueReminder, readReminder, spokenDue } from "./voiceReminderText.ts";

const PARIS = "Europe/Paris";
const NEW_YORK = "America/New_York";
/** Wednesday, March 4, 2026, 10:00 in Paris. */
const NOW = Date.UTC(2026, 2, 4, 9);

/** `text | when it is due`, or the question. */
const read = (sentence: string, now = NOW, zone: string | undefined = PARIS) => {
  const request = readReminder(sentence, now, zone);
  if (request?.kind === "set") return `${request.text} | ${spokenDue(request.dueAt, now, zone)}`;
  return request?.kind === "question" ? request.question : request;
};
const due = (sentence: string, now: number, zone: string) => {
  const request = readReminder(sentence, now, zone);
  return request?.kind === "set" ? request.dueAt : request;
};
const answered = (
  sentence: string,
  answer: string,
  later = NOW,
  zone: string | undefined = PARIS,
  how = { addressed: true, claimed: false },
) => {
  const request = readReminder(sentence, NOW, zone);
  if (request?.kind !== "question") throw new Error("Expected a question.");
  const next = continueReminder(request.pending, answer, later, zone, how);
  if (next === null || next === "dropped") return next;
  return next.kind === "set"
    ? `${next.text} | ${spokenDue(next.dueAt, later, zone)}`
    : next.question;
};

describe("readReminder", () => {
  it.each([
    ["Remind me at 3 to call the florist", "call the florist | today at 3 PM"],
    ["Remind me in 20 minutes to check the oven.", "check the oven | in 20 minutes, at 10:20 AM"],
    ["Remind me to call the florist tomorrow at 9", "call the florist | tomorrow at 9 AM"],
    ["Tomorrow at 9, remind me to water the plants", "water the plants | tomorrow at 9 AM"],
    ["remind me tomorrow to catch the bus at 9", "catch the bus | tomorrow at 9 AM"],
    ["Set a reminder for 3:30 pm to pick up Sam", "pick up Sam | today at 3:30 PM"],
    ["Add a reminder to call Sam at 3", "call Sam | today at 3 PM"],
    [
      "Remind me at 3 to add the invoice to the board",
      "add the invoice to the board | today at 3 PM",
    ],
    ["Director, can you remind me at half past four to leave please?", "leave | today at 4:30 PM"],
    ["remind me at quarter to five to leave", "leave | today at 4:45 PM"],
    ["remind me at three thirty to go", "go | today at 3:30 PM"],
    ["remind me at 15:45 to go", "go | today at 3:45 PM"],
    ["remind me at 12 to eat", "eat | in 2 hours, at 12 PM"],
    ["remind me at 9 to pay", "pay | today at 9 PM"],
    ["remind me at midnight to sleep", "sleep | tomorrow at 12 AM"],
    ["remind me in an hour and a half to eat", "eat | in 1 hour and 30 minutes, at 11:30 AM"],
    ["remind me in 3 days to eat", "eat | Saturday, March 7 at 10 AM"],
    ["remind me next Monday at 9 to pay", "pay | Monday, March 9 at 9 AM"],
    ["remind me to pay rent on the 1st at 9", "pay rent | Wednesday, April 1 at 9 AM"],
    ["remind me on March 5th at 3 p.m. to go", "go | tomorrow at 3 PM"],
    ["set a reminder for 3 to call Ada", "call Ada | today at 3 PM"],
    ["set a reminder for nine tomorrow morning to call Ada", "call Ada | tomorrow at 9 AM"],
    ["set a reminder for ten to 3 to leave", "leave | today at 2:50 PM"],
    ["set a reminder for me to call Ada at 3", "call Ada | today at 3 PM"],
    ["set a reminder about the oven at 3", "the oven | today at 3 PM"],
    ["remind me in 1 minute to go", "go | in 1 minute, at 10:01 AM"],
  ])("sets %s", (sentence, expected) => {
    expect(read(sentence)).toBe(expected);
  });

  it.each([
    [
      "Remind me at 3 to call about the meeting at 5",
      "call about the meeting at 5 | today at 3 PM",
    ],
    ["remind me to book a table for 4 at 7 pm", "book a table for 4 | today at 7 PM"],
    ["remind me at 3 to read chapter 3", "read chapter 3 | today at 3 PM"],
  ])("keeps the person's own words in %s", (sentence, expected) => {
    expect(read(sentence)).toBe(expected);
  });

  it.each([
    ["Remind me to call Ada", "When should I remind you?"],
    ["Remind me later to call Ada", "When should I remind you?"],
    ["remind me by Friday to pay", "When should I remind you?"],
    ["Remind me at 3", "What should I remind you about?"],
    ["remind me Friday to send the invoice", "What time should I remind you?"],
    ["remind me tomorrow morning to run", "What time should I remind you?"],
    ["remind me at 6 tomorrow to run", "6 in the morning, or in the evening?"],
    ["remind me at 9 a.m. to pay", "9 AM has already passed today. Should I make it tomorrow?"],
    ["remind me at 25 to go", "What time exactly?"],
    ["remind me at 3 at 5 to go", "When exactly should I remind you?"],
    ["remind me next Friday at 9 to pay", "Friday, March 6, or Friday, March 13?"],
    ["remind me on February 30 at 3 to go", "That date doesn't exist. What day do you mean?"],
    ["remind me in 3 years to go", "When should I remind you?"],
    ["set a reminder", "When should I remind you?"],
    ["set a reminder for 3", "What should I remind you about?"],
    [
      "remind me in 30 seconds to go",
      "That's less than a minute away, too soon for a reminder. When should it be?",
    ],
    [
      "remind me every day at 9 to run",
      "I can only remind you once, not again and again. When should I do it?",
    ],
  ])("asks about %s", (sentence, question) => {
    expect(read(sentence)).toBe(question);
  });

  it.each([
    "remind me what we decided yesterday",
    "remind me about the pricing decision",
    "remind me who owns the release",
    "Remind me again",
    "She will remind me to go at 3",
    "What is on the board today at 3?",
    "remind me in detail what to do next",
    "Cancel the outcome about reminders",
    "Cancel the reminders outcome",
    "Add a reminder to the board to call John",
    "Director, create a reminder on my board to pay rent",
    "Add a reminder to call John to the board",
    "add a reminder feature to the portal",
    "add a reminder to the calendar page",
    "set a reminder email for clients",
    "set a reminder for 3 people to ship the build",
    "make a reminder system",
    "create a reminder for the team to ship the build",
  ])("leaves %s to the rest of the call", (sentence) => {
    expect(readReminder(sentence, NOW, PARIS)).toBeNull();
  });

  it("reads the device's zone and never a fixed one", () => {
    const sentence = "remind me tomorrow at 9 to call";
    expect(due(sentence, NOW, PARIS)).toBe(Date.UTC(2026, 2, 5, 8));
    expect(due(sentence, NOW, NEW_YORK)).toBe(Date.UTC(2026, 2, 5, 14));
    expect(due(sentence, NOW, "Asia/Kolkata")).toBe(Date.UTC(2026, 2, 5, 3, 30));
    // At 23:30 in Tokyo it is still the day before in Paris.
    const late = Date.UTC(2026, 2, 4, 14, 30);
    expect(due(sentence, late, "Asia/Tokyo")).toBe(Date.UTC(2026, 2, 5, 0));
  });

  it("knows how long from now without a zone, and asks for that when only a clock was said", () => {
    expect(read("remind me in 20 minutes to go", NOW, "Not/AZone")).toBe("go | in 20 minutes");
    // "EST" is no place: it never changes its clocks, so in summer it would be an hour off.
    for (const zone of ["Not/AZone", "EST"])
      expect(read("remind me at 3 to go", NOW, zone)).toBe(
        "I don't know your time zone. How long from now should I remind you?",
      );
  });

  it("asks about an hour the clocks skip or repeat, and keeps the wall time across a change", () => {
    // Paris goes forward on Sunday, March 29, 2026 and back on Sunday, October 25.
    const spring = Date.UTC(2026, 2, 28, 9);
    expect(read("remind me tomorrow at 2:30 am to go", spring)).toBe(
      "The clocks go forward then, so 2:30 AM doesn't exist that day. What time instead?",
    );
    expect(due("remind me tomorrow at 9 to go", spring, PARIS)).toBe(Date.UTC(2026, 2, 29, 7));
    expect(due("remind me in 2 days to go", spring, PARIS)).toBe(Date.UTC(2026, 2, 30, 8));
    const autumn = Date.UTC(2026, 9, 24, 8);
    expect(read("remind me tomorrow at 2:30 am to go", autumn)).toBe(
      "The clocks go back then, so 2:30 AM happens twice. What time instead?",
    );
    expect(due("remind me tomorrow at 9 to go", autumn, PARIS)).toBe(Date.UTC(2026, 9, 25, 8));
  });

  it("tells setting one from asking about them", () => {
    expect(
      [
        "remind me to call Ada",
        "set a reminder for 3 to call Ada",
        "What reminders do I have?",
        "cancel all my reminders",
        "make a reminder system",
      ].map((sentence) => asksToRemind(sentence, NOW, PARIS)),
    ).toEqual([true, true, false, false, false]);
  });

  it("reads questions about and cancellations of reminders", () => {
    expect(readReminder("What reminders do I have?", NOW, PARIS)).toEqual({ kind: "list" });
    expect(readReminder("List my reminders", NOW, PARIS)).toEqual({ kind: "list" });
    expect(readReminder("cancel all my reminders", NOW, PARIS)).toMatchObject({ all: true });
    expect(readReminder("cancel the reminder to call the florist", NOW, PARIS)).toMatchObject({
      kind: "cancel",
      all: false,
      about: "call florist",
    });
  });
});

describe("continueReminder", () => {
  it.each([
    ["Remind me to call Ada", "at 3", "call Ada | today at 3 PM"],
    ["Remind me to call Ada", "3", "call Ada | today at 3 PM"],
    ["Remind me to call Ada", "20 minutes", "call Ada | in 20 minutes, at 10:20 AM"],
    ["Remind me to call Ada", "tomorrow", "What time should I remind you?"],
    ["Remind me at 3", "to call Ada", "call Ada | today at 3 PM"],
    ["remind me at 6 tomorrow to run", "evening", "run | tomorrow at 6 PM"],
    ["remind me at 6 tomorrow to run", "6 am", "run | tomorrow at 6 AM"],
    ["remind me at 9 a.m. to pay", "yes", "pay | tomorrow at 9 AM"],
    ["remind me next Friday at 9 to pay", "the 13th", "pay | Friday, March 13 at 9 AM"],
    ["Remind me to call Ada", "never mind", "dropped"],
    ["Remind me to call Ada", "open the board", null],
    ["Remind me to call Ada", "yes", null],
    ["Remind me at 3", "what's on the board?", null],
  ])("%s, then %s", (sentence, answer, expected) => {
    expect(answered(sentence, answer)).toBe(expected);
  });

  it("takes words as the reminder only when they are an answer to it", () => {
    const say = (answer: string, addressed: boolean, claimed: boolean) =>
      answered("Remind me at 3", answer, NOW, PARIS, { addressed, claimed });
    // An order the Director knows is that order, whatever question is open.
    expect(say("Director, pause everything", true, true)).toBeNull();
    expect(say("to pause everything", true, true)).toBeNull();
    // Others in the room are heard too. Only words shaped like an answer count from them.
    expect(say("I had such a nice walk", false, false)).toBeNull();
    expect(say("call Ada", false, false)).toBeNull();
    expect(say("to call Ada", false, false)).toBe("call Ada | today at 3 PM");
    expect(say("about the oven", false, false)).toBe("the oven | today at 3 PM");
    expect(say("that the shop is closed", false, false)).toBe("the shop is closed | today at 3 PM");
    expect(say("Director, call Ada", true, false)).toBe("call Ada | today at 3 PM");
  });

  it("does not start a stated length again with the answer", () => {
    expect(answered("Remind me in 20 minutes", "to call Ada", NOW + 60_000)).toBe(
      "call Ada | in 19 minutes, at 10:20 AM",
    );
    expect(answered("Remind me in 1 minute", "to call Ada", NOW + 90_000)).toBe(
      "That time has just passed. When should I remind you?",
    );
  });
});
