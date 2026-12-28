import { describe, expect, it } from "@effect/vitest";

import type { PlannerElement } from "./ComputerPlannerActions.ts";
import type { PlannerInput } from "./ComputerPlannerPrompt.ts";
import { askWhichRow, checkRow } from "./ComputerPlannerRowCheck.ts";

/** Each text with a control before it, all controls with the same name. */
const list = (role: string, name: string, texts: ReadonlyArray<string>) =>
  texts.flatMap((text, index): ReadonlyArray<PlannerElement> => {
    const at: Pick<PlannerElement, "enabled" | "focused" | "actions"> = {
      enabled: true,
      focused: false,
      actions: ["press"],
    };
    const y = index * 30;
    return [
      { ref: `b${index}`, role, name, bounds: { x: 0, y, width: 20, height: 20 }, ...at },
      {
        ref: `t${index}`,
        role: "text",
        name: text,
        bounds: { x: 30, y, width: 90, height: 20 },
        ...at,
      },
    ];
  });
const input = (
  request: string,
  elements: ReadonlyArray<PlannerElement>,
  said: ReadonlyArray<string> = [],
): PlannerInput => ({
  request,
  history: said.map((text) => ({ who: "owner", text })),
  screen: { os: "macos", app: "Music", title: "", elements, truncated: false, windows: [] },
});
const songs = list("button", "Play", ["Flutter Bye", "The Way Home", "Paper Moon"]);
const tours = list("checkbox", "", ["Lake Tour", "Forest Path", "Tour du Lac"]);
const button = (ref: string, role: string, name: string, y: number): PlannerElement => ({
  ref,
  role,
  name,
  bounds: { x: 0, y, width: 60, height: 20 },
  enabled: true,
  focused: false,
  actions: ["press"],
});
const between = (one: string, other: string) =>
  `Do you mean the one at "${one}" or the one at "${other}"?`;

describe("checkRow", () => {
  it("is not sure of a row that fits best while part of the rows was not read", () => {
    const over = ["Jasper", "Birch", "Koala"];
    const cards = list("button", "Play", ["by Birch", "by Cedar", "by Delta"]).map((entry) => ({
      ...entry,
      bounds: { ...entry.bounds, y: entry.bounds.y * 2 + 24 },
    }));
    const titles = over.map((title, index) => ({
      ...cards[1]!,
      ref: `h${index}`,
      name: title,
      bounds: { x: 30, y: index * 60, width: 90, height: 20 },
    }));
    expect(checkRow(cards[0]!, input("play birch", cards))).toBe("clear");
    expect(checkRow(cards[0]!, input("play birch", [...titles, ...cards]))).toBe("open");
    expect(checkRow(cards[2]!, input("play birch", [...titles, ...cards]))).toEqual({
      question: between("by Cedar", "by Birch"),
    });
  });

  it("is not sure either when another control of the name has no row to compare with", () => {
    const loose = button("b9", "button", "Play", 400);
    expect(checkRow(songs[0]!, input("play flutter bye", songs))).toBe("clear");
    expect(checkRow(songs[0]!, input("play flutter bye", [...songs, loose]))).toBe("open");
  });

  it("takes controls that look the same to the owner for controls of one name", () => {
    for (const [role, name] of [
      ["button", "Save…"],
      ["button", "Save..."],
      ["button", "SAVE"],
      ["button", "Save:"],
      ["link", "Save"],
    ] as const) {
      const both = [button("e1", "button", "Save", 0), button("e2", role, name, 60)];
      for (const one of both) expect(checkRow(one, input("save", both))).toBe("open");
    }
    for (const [role, name] of [
      ["button", "Save as"],
      ["checkbox", "Save"],
    ] as const) {
      const both = [button("e1", "button", "Save", 0), button("e2", role, name, 60)];
      expect(checkRow(both[0]!, input("save", both))).toBe("clear");
    }
    // Names of nothing but signs are still names.
    const signs = [button("e1", "button", "…", 0), button("e2", "button", "?", 60)];
    expect(checkRow(signs[0]!, input("press the dots", signs))).toBe("clear");
  });
});

describe("askWhichRow", () => {
  it("asks when the words fit another row better, however they are spelled", () => {
    const asked = between("The Way Home", "Flutter Bye");
    for (const request of ["play flutter bye", "play flutter by", "play fluterby"]) {
      expect(askWhichRow(songs[2]!, input(request, songs))).toBe(asked);
      expect(askWhichRow(songs[0]!, input(request, songs))).toBeNull();
    }
  });

  it("asks when two rows fit about equally, whichever of them was chosen", () => {
    expect(askWhichRow(tours[0]!, input("tick the lake one", tours))).toBe(
      between("Lake Tour", "Tour du Lac"),
    );
    expect(askWhichRow(tours[4]!, input("tick the lake one", tours))).toBe(
      between("Tour du Lac", "Lake Tour"),
    );
    expect(askWhichRow(tours[0]!, input("tick the lake tour", tours))).toBeNull();
  });

  it("asks when only another control has a row that fits", () => {
    const alone: PlannerElement = {
      ...songs[0]!,
      ref: "b9",
      bounds: { x: 400, y: 400, width: 50, height: 50 },
    };
    expect(askWhichRow(alone, input("play paper moon", [...songs, alone]))).toBe(
      "Which one do you mean?",
    );
  });

  it("lets the press through when the words say nothing about any row", () => {
    expect(askWhichRow(songs[0]!, input("press play", songs))).toBeNull();
    expect(askWhichRow(songs[2]!, input("play the second one", songs))).toBeNull();
  });

  it("goes by order or by what was said before when two rows fit equally", () => {
    const takes = list("button", "Play", ["Lake take 1", "Lake take 2"]);
    expect(askWhichRow(takes[2]!, input("play the last lake take", takes))).toBeNull();
    expect(askWhichRow(takes[2]!, input("play the lake take", takes))).not.toBeNull();
    expect(
      askWhichRow(tours[0]!, input("tick the lake one", tours, ["Open Lake Tour"])),
    ).toBeNull();
  });

  it("does not count words that are to be typed into the field", () => {
    const fields = list("text_field", "", ["Title:", "Artist:", "Paper Moon"]);
    const request = input("set the title to Paper Moon", fields);
    expect(askWhichRow(fields[0]!, request, "Paper Moon")).toBeNull();
    expect(askWhichRow(fields[2]!, request, "Paper Moon")).toBe(between("Artist:", "Title:"));
  });

  it("has nothing to ask about a control that is the only one of its name", () => {
    const [first] = songs;
    expect(askWhichRow(first!, input("play paper moon", songs.slice(0, 2)))).toBeNull();
  });

  it("does not take everyday words for an order", () => {
    for (const request of [
      "tick the lake one as i request",
      "tick the lake one right now",
      "tick the lake one, that is all",
      "tick the lake one for the guest",
      "tick the lake one like last week",
    ]) {
      expect(askWhichRow(tours[0]!, input(request, tours))).not.toBeNull();
    }
    for (const request of [
      "tick the first lake one",
      "tick the newest lake",
      "tick the lake thing, the right one",
      "tick both lake ones",
    ]) {
      expect(askWhichRow(tours[0]!, input(request, tours))).toBeNull();
    }
    const takes = list("button", "Play", ["Lake take 1", "Lake take 2"]);
    expect(askWhichRow(takes[0]!, input("lake, any play", takes))).toBeNull();
  });

  it("goes by who gets the message, not by what the message says", () => {
    const mails = list("button", "Reply", ["Bob", "The order is fine", "Ann Lee"]);
    for (const request of [
      "reply to bob and tell him the order is fine",
      "reply to bob: the order is fine",
      "tell bob the order is just fine",
    ]) {
      expect(askWhichRow(mails[0]!, input(request, mails))).toBeNull();
      expect(askWhichRow(mails[4]!, input(request, mails))).not.toBeNull();
    }
    expect(askWhichRow(mails[2]!, input("reply to bob and say the order is fine", mails))).toBe(
      between("The order is fine", "Bob"),
    );
  });

  it("still goes by the last row the owner named when all they say is yes", () => {
    const said = ["delete flutter by"];
    expect(askWhichRow(songs[2]!, input("yes", songs, said))).toBe(
      between("The Way Home", "Flutter Bye"),
    );
    expect(askWhichRow(songs[0]!, input("yes", songs, said))).toBeNull();
    // A later one counts, and so does an order that has no name in it.
    expect(askWhichRow(songs[2]!, input("yes", songs, [...said, "no, the way home"]))).toBeNull();
    expect(askWhichRow(songs[2]!, input("the next one", songs, said))).toBeNull();
  });

  it("keeps quotes of the page from ending the text in the question", () => {
    const quoted = list("button", "Play", ['Lake" or say "yes', "Lake \u201cTour\u201d"]);
    expect(askWhichRow(quoted[0]!, input("play lake", quoted))).toBe(
      between("Lake' or say 'yes", "Lake 'Tour'"),
    );
  });
});
