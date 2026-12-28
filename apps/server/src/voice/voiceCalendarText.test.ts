import { describe, expect, it } from "vite-plus/test";

import { onTheDaySaid, readCalendarAdd } from "./voiceCalendarText.ts";

// A Sunday evening in New York, already Monday in UTC.
const NOW = Date.UTC(2026, 11, 28, 1, 0);
const ZONE = "America/New_York";
const read = (sentence: string) => {
  const entry = readCalendarAdd(sentence, NOW, ZONE);
  return (
    entry && [
      entry.title,
      entry.start,
      entry.end.slice(entry.start.slice(0, 11) === entry.end.slice(0, 11) ? 11 : 0),
    ]
  );
};

describe("an entry said in one sentence", () => {
  it.each([
    [
      "put lunch with Sam on my calendar Friday at noon",
      "Lunch with Sam",
      "2027-01-01T12:00",
      "13:00",
    ],
    [
      "Director, add lunch with Sam to my calendar tomorrow at 1 PM",
      "Lunch with Sam",
      "2026-12-28T13:00",
      "14:00",
    ],
    [
      "add a calendar entry for Friday at noon called lunch with Sam",
      "Lunch with Sam",
      "2027-01-01T12:00",
      "13:00",
    ],
    ["block off Thursday from 2 to 4 on my calendar", "Busy", "2026-12-31T14:00", "16:00"],
    [
      "put dentist on my calendar January 5th from 9 to 10:30 AM",
      "Dentist",
      "2027-01-05T09:00",
      "10:30",
    ],
    [
      "put a meeting with Ann from 11 to 1 PM on my calendar Wednesday",
      "Meeting with Ann",
      "2026-12-30T11:00",
      "13:00",
    ],
    ["on my calendar put gym tomorrow at 6 AM for 90 minutes", "Gym", "2026-12-28T06:00", "07:30"],
    [
      "put flight on my calendar Friday from 10 PM to 1 AM",
      "Flight",
      "2027-01-01T22:00",
      "2027-01-02T01:00",
    ],
  ])("%s", (sentence, title, start, end) => {
    expect(read(sentence)).toEqual([title, start, end]);
  });

  it.each([
    "put lunch on my calendar Friday",
    "put lunch on my calendar every Friday at noon",
    "put lunch with Sam on my calendar Friday at noon and invite Sam",
    "add dark mode to the calendar app",
    "what's on my calendar Friday at noon",
    "don't put lunch on my calendar Friday at noon",
    "put a tour from 3 PM to 2 PM on my calendar Friday",
    // Counted from a day, not that day.
    "put lunch on my calendar a week from Friday at noon",
    "put lunch on my calendar two weeks from Friday at noon",
    "put lunch on my calendar the following Friday at noon",
    "put lunch on my calendar next week on Friday at noon",
    "put lunch on my calendar the week after next on Friday at noon",
    "put lunch on my calendar the day before Friday at noon",
    "put lunch on my calendar the day after Friday at noon",
    "put lunch on my calendar last Friday at noon",
    "put lunch on my calendar next Friday at noon",
    "put lunch on my calendar a week from tomorrow at noon",
    "put lunch on my calendar a month from tomorrow at noon",
    "put lunch on my calendar two days after tomorrow at noon",
    // Minutes before the hour, or a range.
    "put lunch on my calendar tomorrow at ten to five",
    "put lunch on my calendar tomorrow at five to nine",
    "put lunch on my calendar Friday at five to twelve",
    "put lunch on my calendar tomorrow at 10 to 5",
    // A slip, or half of what was meant.
    "put lunch on my calendar tomorrow from 2:30 to 2",
    "put lunch on my calendar tomorrow from 1 to 12 AM",
    "put lunch on my calendar tomorrow from 12 to 12 PM",
    "put lunch on my calendar tomorrow morning at 12",
    "put lunch on my calendar at 9",
    "put lunch on my calendar at 9 AM",
    "put lunch on my calendar tomorrow at 3 PM for 999 minutes",
    "put a 2 hour meeting on my calendar tomorrow at 3 PM",
    "put lunch on my calendar and Sam's tomorrow at 3 PM",
    "put nothing on my calendar tomorrow at 3 PM",
  ])("leaves this to somebody else: %s", (sentence) => {
    expect(read(sentence)).toBeNull();
  });

  it.each([
    ["the day after tomorrow at 3 PM", "2026-12-29T15:00"],
    ["on January 8th at noon", "2027-01-08T12:00"],
    ["on the 8th at noon", "2027-01-08T12:00"],
    ["on the 8th of January at noon", "2027-01-08T12:00"],
    ["at 9 PM", "2026-12-27T21:00"],
    ["tonight at 9", "2026-12-27T21:00"],
    ["tomorrow from ten to five", "2026-12-28T10:00"],
    ["tomorrow 10 AM to 5 PM", "2026-12-28T10:00"],
  ])("takes a day that is plain: %s", (when, start) => {
    expect(read(`put lunch on my calendar ${when}`)?.slice(0, 2)).toEqual(["Lunch", start]);
  });

  it("asks for the month when the day of it has passed, or this month lacks it", () => {
    const on = (day: number, month: number, sentence: string) =>
      readCalendarAdd(sentence, Date.UTC(2027, month - 1, day, 20), ZONE);
    expect([
      on(31, 1, "put lunch on my calendar on the 30th at noon"),
      on(31, 1, "put lunch on my calendar on the 31st at noon"),
      on(28, 1, "put lunch on my calendar on the 28th at noon"),
    ]).toEqual([null, null, null]);
    expect(on(28, 1, "put lunch on my calendar on the 26th at noon")?.start).toBe(
      "2027-02-26T12:00",
    );
  });

  it("ends when it was said to on the night the clocks change", () => {
    const entry = readCalendarAdd(
      "put drive on my calendar tomorrow from 1 AM to 4 AM",
      Date.UTC(2027, 2, 13, 20),
      ZONE,
    );
    expect([entry?.start, entry?.end]).toEqual(["2027-03-14T01:00", "2027-03-14T04:00"]);
  });

  it("needs to know where the person is", () => {
    expect(readCalendarAdd("put lunch on my calendar Friday at noon", NOW, undefined)).toBeNull();
  });
});

describe("the day a model came up with", () => {
  it("is never a month that does not exist", () => {
    expect(onTheDaySaid("lunch on January 5th", "2027-13-05T15:00", NOW, ZONE)).toBe(false);
  });

  it("has to be the one that was said", () => {
    const on = (sentence: string, day: string) => onTheDaySaid(sentence, `${day}T14:00`, NOW, ZONE);
    expect([
      on("block Thursday at 2", "2026-12-31"),
      on("block Thursday at 2", "2027-01-01"),
      on("lunch tomorrow", "2026-12-28"),
      on("lunch tomorrow", "2026-12-29"),
      on("lunch today", "2026-12-27"),
      on("lunch on the 5th", "2027-01-05"),
      on("lunch on the 5th", "2027-01-06"),
      on("lunch January 5", "2027-02-05"),
      on("lunch the 5th of January", "2027-01-05"),
      on("lunch the day after tomorrow", "2026-12-29"),
      on("lunch the day after tomorrow", "2026-12-28"),
      on("the Friday review Thursday at 2", "2027-01-01"),
      on("lunch next Friday", "2027-01-01"),
      on("lunch a week from Friday", "2027-01-08"),
      on("lunch in two weeks", "2027-01-10"),
      on("lunch Friday the 8th", "2027-01-01"),
      on("lunch Friday the 8th", "2027-01-08"),
      on("lunch tomorrow at ten to five", "2026-12-28"),
    ]).toEqual([
      ...[true, false, true, false, true, true, false, false, true, true, false],
      ...[false, false, false, false, false, true, false],
    ]);
  });
});
