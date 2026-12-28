import { describe, expect, it } from "@effect/vitest";

import type { PlannerElement } from "./ComputerPlannerActions.ts";
import { isControl } from "./ComputerPlannerPrompt.ts";
import { findRows, readRows, shortRow } from "./ComputerPlannerRows.ts";
import { drawRowLayouts, type LayoutKind } from "./testFixtures/rowLayouts.ts";

type Box = readonly [x: number, y: number, width?: number, height?: number];

const element = (
  ref: string,
  role: string,
  name: string,
  [x, y, width = 60, height = 20]: Box,
  parent?: string,
): PlannerElement => ({
  ref,
  role,
  name,
  bounds: { x, y, width, height },
  enabled: true,
  focused: false,
  actions: /^(button|checkbox|link|radio)$/u.test(role) ? ["press"] : [],
  ...(parent === undefined ? {} : { parent }),
});
const rowsOf = (elements: ReadonlyArray<PlannerElement>) =>
  Object.fromEntries(
    [...findRows(elements, isControl)].map(([ref, row]) => [ref, shortRow(row)] as const),
  );
const songs = ["Flutter Bye", "The Way Home", "Paper Moon"];
const flat = (line: (song: string, index: number) => ReadonlyArray<PlannerElement>) =>
  songs.flatMap(line);

describe("findRows", () => {
  it("reads the text after the control or before it, as the whole column stands", () => {
    const textAt = (x: number) =>
      flat((song, index) => [
        element(`b${index}`, "button", "Play", [100, index * 30, 20]),
        element(`t${index}`, "text", song, [x, index * 30, 80]),
      ]);
    const expected = { b0: songs[0], b1: songs[1], b2: songs[2] };
    expect(rowsOf(textAt(130))).toEqual(expected);
    expect(rowsOf(textAt(10))).toEqual(expected);
  });

  it("says nothing when the list has the texts in another order than the screen", () => {
    const shuffled = [
      element("t0", "text", "Lake Tour", [40, 0]),
      element("b1", "checkbox", "", [10, 30, 14, 14]),
      element("t1", "text", "Forest Path", [40, 30]),
      element("b0", "checkbox", "", [10, 0, 14, 14]),
      element("t2", "text", "Tour du Lac", [40, 60]),
      element("b2", "checkbox", "", [10, 60, 14, 14]),
    ];
    expect(rowsOf(shuffled)).toEqual({});
  });

  it("gives the button that closes a tab the name of the tab it is in", () => {
    const tab = (song: string, index: number, buttons: ReadonlyArray<string>) => [
      element(`t${index}`, "tab", song, [index * 120, 0, 120]),
      ...buttons.map((name, nth) =>
        element(
          `b${index}${nth}`,
          "button",
          name,
          [index * 120 + 80 + nth * 20, 0, 18],
          `t${index}`,
        ),
      ),
    ];
    expect(rowsOf(flat((song, index) => tab(song, index, ["Close tab"])))).toEqual({
      b00: songs[0],
      b10: songs[1],
      b20: songs[2],
    });
    expect(rowsOf(flat((song, index) => tab(song, index, ["", ""])))).toEqual({});
  });

  it("reads the other cells of a table line", () => {
    const line = (row: number, cells: ReadonlyArray<string>) => [
      element(`r${row}`, "row", "", [0, row * 30, 400]),
      ...cells.map((name, at) =>
        element(`r${row}c${at}`, "cell", name, [at * 100, row * 30, 100], `r${row}`),
      ),
      element(`r${row}x`, "cell", "", [300, row * 30, 100], `r${row}`),
      element(`b${row}`, "button", "Pay", [310, row * 30], `r${row}x`),
    ];
    expect(
      rowsOf([...line(0, ["Loomis Rental", "$ 240"]), ...line(1, ["Harbor Print", "$ 90"])]),
    ).toMatchObject({ b0: "Loomis Rental, $ 240", b1: "Harbor Print, $ 90" });
  });

  it("goes by the day when a week holds the same event twice", () => {
    const day = (at: number, name: string) => [
      element(`d${at}`, "cell", `${name} Standup`, [at * 100, 0, 100, 90], "week"),
      element(`l${at}`, "link", name, [at * 100, 0, 30], `d${at}`),
      element(`b${at}`, "button", "Standup", [at * 100, 40, 90], `d${at}`),
    ];
    const week = element("week", "row", "Week 49", [0, 0, 700, 90]);
    expect(rowsOf([week, ...day(0, "December 1"), ...day(1, "December 2")])).toEqual({
      b0: "December 1",
      b1: "December 2",
    });
  });

  it("does not take the title of the box beside it", () => {
    const box = (at: number, name: string) => [
      element(`c${at}`, "cell", name, [at * 500, 0, 400, 30], "line"),
      element(`h${at}`, "heading", name, [at * 500, 0, 400, 30], `c${at}`),
      element(`b${at}`, "link", "More", [at * 500 + 350, 5, 40], `h${at}`),
    ];
    const line = element("line", "group", "", [0, 0, 900, 30]);
    expect(rowsOf([line, ...box(0, "Arrivals"), ...box(1, "Departures")])).toEqual({
      b0: "Arrivals",
      b1: "Departures",
    });
  });

  it("says nothing for a text over or under the button, which may be the next card's", () => {
    // Four pixels from the button down to the title of the next card, and more up to its own.
    const cards = ["Alder Ridge", "Birch Jasper", "Cedar Hollow", "Dune Walker"].flatMap(
      (title, at) => [
        element(`t${at}`, "text", title, [20, 100 + at * 90, 150, 16]),
        element(`a${at}`, "text", `by Artist ${at + 1}`, [20, 126 + at * 90, 100, 14]),
        element(`b${at}`, "button", "Play", [20, 150 + at * 90, 60, 36]),
      ],
    );
    const more = element("m", "text", "Load more", [20, 460]);
    expect(rowsOf([...cards, more])).toEqual({});
    const sideBySide = flat((song, at) => [
      element(`t${at}`, "heading", song, [at * 200, 0, 150]),
      element(`b${at}`, "button", "Add to Cart", [at * 200, 40, 100]),
    ]);
    expect(rowsOf(sideBySide)).toEqual({});
  });

  it("takes only the title of its own card when the cards next to it have no button", () => {
    const grid = flat((song, at) => [
      element(`t${at}`, "text", song, [0, at * 40, 120]),
      element(`b${at}`, "button", "Play", [130, at * 40]),
      element(`n${at}`, "text", `Next ${song}`, [200, at * 40, 120]),
    ]);
    expect(rowsOf(grid)).toEqual({});
    const before = flat((song, at) => [
      element(`b${at}`, "button", "Play", [0, at * 40]),
      element(`t${at}`, "text", song, [70, at * 40, 120]),
      element(`n${at}`, "text", `Next ${song}`, [200, at * 40, 120]),
    ]);
    expect(rowsOf(before)).toEqual({ b0: songs[0], b1: songs[1], b2: songs[2] });
  });

  it("does not give the end of one entry to the entry under it", () => {
    // Who wrote it stands on top of each note, and what others thought of it at the bottom.
    const note = (at: number, writer: string, liked: string) => [
      element(`w${at}`, "link", writer, [0, at * 200, 70]),
      element(`f${at}`, "text_area", "", [0, at * 200 + 24, 600, 100]),
      element(`i${at}`, "image", liked, [0, at * 200 + 140, 60, 40]),
    ];
    const rows = rowsOf([
      ...note(0, "Sam", "eyes: Johnny"),
      ...note(1, "Johnny", "heart: Bob"),
      ...note(2, "Sam", "star: Steven"),
      ...note(3, "Johnny", "train: Sam"),
    ]);
    expect(rows).not.toHaveProperty("w1");
    expect(rows).not.toHaveProperty("w3");
  });

  it("says nothing when the text could belong to the control above or the one below", () => {
    const even = flat((song, index) => [
      element(`t${index}`, "text", song, [0, index * 60]),
      element(`b${index}`, "button", "", [0, index * 60 + 30]),
    ]);
    expect(rowsOf([...even, element("t3", "text", "The End", [0, 180])])).toEqual({});
  });

  it("says nothing when the same text stands beside all of them", () => {
    const same = songs.flatMap((_, index) => [
      element(`b${index}`, "button", "Play", [0, index * 30]),
      element(`t${index}`, "text", "New", [80, index * 30]),
    ]);
    expect(rowsOf(same)).toEqual({});
  });

  it("does not take one choice for the label of the choice next to it", () => {
    const choices = ["Small", "Large"].flatMap((name, index) => [
      element(`n${index}`, "radio", name, [30, index * 30]),
      element(`b${index}`, "radio", "", [0, index * 30, 20]),
    ]);
    expect(rowsOf(choices)).toEqual({});
  });

  it("gives a control in a title bar its title, and leaves a menu lying over a title alone", () => {
    const widget = (at: number, name: string, role: string, y: number) => [
      element(`h${at}`, "heading", name, [0, at * 400, 300, 24]),
      element(`b${at}`, role, "Close", [270, at * 400 + y, 20, 20]),
    ];
    expect(
      rowsOf([...widget(0, "Visits", "button", 2), ...widget(1, "Movers", "button", 2)]),
    ).toEqual({ b0: "Visits", b1: "Movers" });
    expect(
      rowsOf([...widget(0, "Visits", "menu_item", 2), ...widget(1, "Movers", "menu_item", 30)]),
    ).toEqual({});
  });

  it("does not take a heading that stays in place for the title of the card that it lies over", () => {
    const cards = songs.flatMap((song, at) => [
      element(`t${at}`, "heading", song, [0, at * 100 + 30, 160, 20]),
      element(`b${at}`, "button", "Edit", [40, at * 100, 30, 16]),
    ]);
    expect(rowsOf([element("h", "heading", "Library", [20, 0, 90, 18]), ...cards])).toEqual({});
  });

  it("gives a field without a name the label with a colon right before it", () => {
    const field = (label: string) => [
      element("t", "text", label, [0, 0, 60]),
      element("f", "text_field", "", [70, 0, 90]),
    ];
    expect(rowsOf(field("Weight:"))).toEqual({ f: "Weight:" });
    expect(rowsOf(field("Weight"))).toEqual({});
  });

  it("leaves a control alone that its own name tells apart", () => {
    expect(
      rowsOf([element("b", "button", "Save", [0, 0]), element("t", "text", "Draft", [80, 0])]),
    ).toEqual({});
  });
});

describe("findRows where something else lies on the line", () => {
  const line = (index: number, name: string, box: Box = [40, index * 30, 120]) => [
    element(`t${index}`, "text", name, box),
    element(`b${index}`, "button", "Play", [200, index * 30, 40]),
  ];

  it("does not take a header that stays in place for the text of the line under it", () => {
    for (const header of [[40, 3, 120] as const, [40, 0, 120, 17] as const]) {
      const rows = rowsOf(
        ["Title", ...songs].flatMap((name, index) =>
          line(index, name, index === 0 ? header : undefined),
        ),
      );
      expect(rows).toEqual({ b1: songs[0], b2: songs[1], b3: songs[2] });
    }
  });

  it("does the same for a bar over the last line", () => {
    const rows = rowsOf(
      [...songs, "Now Playing"].flatMap((name, index) =>
        line(index, name, index === 3 ? [40, 94, 120] : undefined),
      ),
    );
    expect(rows).toEqual({ b0: songs[0], b1: songs[1], b2: songs[2] });
  });

  it("does not take a long title for that of the next card, which it runs into", () => {
    const card = (index: number, width: number, titleY: number) => [
      element(`h${index}`, "heading", songs[index]!, [index * 200, titleY, width]),
      element(`b${index}`, "button", "Play", [index * 200 + 140, 0, 40]),
    ];
    // The first title lies over the button of the second card, whose own title is further down.
    expect(rowsOf([...card(0, 390, 0), ...card(1, 120, 40)])).toEqual({});
    // And so does a title of the page over the first button only.
    expect(
      rowsOf([
        element("p", "heading", "Library", [0, 0, 190]),
        ...card(1, 120, 40),
        element("b0", "button", "Play", [140, 0, 40]),
      ]),
    ).toEqual({});
    // In boxes with the button in the bar on top, each title is that of its own box.
    expect(rowsOf([...card(0, 190, 0), ...card(1, 190, 0)])).toEqual({
      b0: songs[0],
      b1: songs[1],
    });
  });
});

describe("readRows", () => {
  const cards = (over: ReadonlyArray<string>) =>
    flat((song, index) => [
      ...(over[index] === undefined
        ? []
        : [element(`h${index}`, "text", over[index], [60, index * 60, 120])]),
      element(`b${index}`, "button", "Play", [0, index * 60 + 24, 40]),
      element(`t${index}`, "text", song, [60, index * 60 + 24, 120]),
    ]);
  const inPartOf = (elements: ReadonlyArray<PlannerElement>) => [
    ...readRows(elements, isControl).inPart,
  ];

  it("says which rows hold a text that could not be read", () => {
    expect(inPartOf(cards([]))).toEqual([]);
    expect(inPartOf(cards(["Jasper", "Birch", "Koala"]))).toEqual(["b0", "b1", "b2"]);
    // One word that comes back in each of them tells nobody which one is meant.
    expect(inPartOf(cards(["Song", "Song", "Song"]))).toEqual([]);
  });
});

describe("shortRow", () => {
  it("keeps the first texts, whole or cut, and nothing twice", () => {
    expect(shortRow(["Flutter Bye", "Flutter", "Mr Smith"])).toBe("Flutter Bye, Mr Smith");
    expect(shortRow(["x".repeat(200)])).toHaveLength(48);
    expect(shortRow(["a".repeat(40), "b".repeat(40)])).toBe("a".repeat(40));
  });
});

describe("findRows on made-up layouts", () => {
  // Tables, lists, stacks, grids and cards side by side, in every order, with buttons missing, a
  // header over the first line, long titles that run into the next card and texts of the page before
  // and after. A row may stay unread, but it is never the row of something else.
  const layouts = drawRowLayouts(20_261_227, 6_000);
  const read = layouts.map((layout) => {
    const rows = findRows(layout.elements, isControl);
    return {
      layout,
      rows: [...layout.own].map(([ref, own]) => ({ ref, own, row: rows.get(ref) ?? [] })),
    };
  });

  it("never gives a button the text of another card or of the page", () => {
    const wrong = read.flatMap(({ layout, rows }) =>
      rows
        .filter(({ own, row }) => row.some((text) => !own.has(text)))
        .map(({ ref, row }) => `${ref} got ${row.join(" | ")} in ${layout.about}`),
    );
    expect(wrong).toEqual([]);
  });

  it("still reads most lines of a table and of a list", () => {
    const shareOf = (kind: LayoutKind) => {
      const rows = read.filter(({ layout }) => layout.kind === kind).flatMap((one) => one.rows);
      expect(rows.length).toBeGreaterThan(1_000);
      return rows.filter(({ row }) => row.length > 0).length / rows.length;
    };
    expect(shareOf("table")).toBeGreaterThan(0.9);
    expect(shareOf("list")).toBeGreaterThan(0.6);
    expect(shareOf("stacked cards")).toBeGreaterThan(0.25);
  });
});
