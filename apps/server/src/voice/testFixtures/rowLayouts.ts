import type { PlannerElement } from "../ComputerPlannerActions.ts";

/** Made-up screens with one and the same button in many cards, to see whose text it is given. */

export type LayoutKind = "table" | "list" | "stacked cards" | "cards side by side" | "grid";

export interface RowLayout {
  readonly kind: LayoutKind;
  /** What was drawn, for the message when a row is wrong. */
  readonly about: string;
  readonly elements: ReadonlyArray<PlannerElement>;
  /** The texts that are about its own card for every button, by ref. */
  readonly own: ReadonlyMap<string, ReadonlySet<string>>;
}

const KINDS = ["table", "list", "stacked cards", "cards side by side", "grid"] as const;
const FIRST = ["Birch", "Copper", "Lake", "Paper", "Amber", "Winter", "Silver", "Orchid"];
const LAST = ["Jasper", "Moon", "Harbor", "Garden", "Signal", "River", "Lantern", "Meadow"];

const HEADER = "Heading title";

/** The same row of numbers from 0 to 1 for the same seed. */
const randomFrom = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

interface Part {
  readonly what: "title" | "sub" | "price" | "picture" | "other" | "button";
  readonly role: string;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const drawOne = (random: () => number): RowLayout => {
  const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  const pick = <T>(from: ReadonlyArray<T>): T => from[Math.floor(random() * from.length)]!;
  const chance = (part: number) => random() < part;
  const shuffled = <T>(from: ReadonlyArray<T>) =>
    from
      .map((entry) => ({ entry, at: random() }))
      .toSorted((a, b) => a.at - b.at)
      .map(({ entry }) => entry);

  const kind = pick(KINDS);
  const isLined = kind === "table" || kind === "list";
  const across =
    kind === "grid" ? between(2, 4) : kind === "cards side by side" ? between(2, 5) : 1;
  const down = kind === "grid" ? between(2, 4) : kind === "cards side by side" ? 1 : between(2, 7);
  const count = across * down;

  const titleRole = kind === "table" ? "cell" : pick(["text", "heading", "link"]);
  const subRole = kind === "table" ? "cell" : pick(["text", "text", "link"]);
  const button = {
    what: "button" as const,
    role: pick(["button", "button", "link", "checkbox"]),
    name: pick(["Play", ""]),
    width: pick([18, 24, 60]),
    height: pick([18, 24, 36]),
  };
  const wanted = shuffled([
    "title" as const,
    "button" as const,
    ...(chance(0.6) ? ["sub" as const] : []),
    ...(chance(0.25) ? ["price" as const] : []),
    ...(chance(0.4) ? ["picture" as const] : []),
    ...(chance(0.25) ? ["other" as const] : []),
  ]);
  const inner = between(2, 24);
  const outer = between(0, 40);
  const hasWideTexts = chance(0.5);
  const shift = pick([0, 0, 75, 150]);
  const isBeside = !isLined && chance(0.3);
  const isTwoLines = kind === "list" && chance(0.4);
  const widthOf = (name: string, full: number) => (hasWideTexts ? full : name.length * 7);

  /** One card from its own top left corner. */
  const cardOf = (index: number): ReadonlyArray<Part> => {
    const title = `${FIRST[index % 8]} ${LAST[(index + (index >> 3)) % 8]}`;
    const sub = `by Artist ${index + 1}`;
    const partOf = (what: Part["what"]): Omit<Part, "x" | "y"> => {
      switch (what) {
        case "button":
          return button;
        case "title":
          return { what, role: titleRole, name: title, width: widthOf(title, 150), height: 16 };
        case "sub":
          return { what, role: subRole, name: sub, width: widthOf(sub, 130), height: 14 };
        case "price":
          return { what, role: "text", name: "Free", width: 30, height: 14 };
        case "picture":
          return { what, role: "image", name: "", width: 120, height: 60 };
        case "other":
          return { what, role: "button", name: "Share", width: 50, height: 24 };
      }
    };
    const parts: Array<Part> = [];
    if (isLined) {
      let x = 0;
      for (const what of wanted) {
        const part = partOf(what);
        const height = what === "picture" ? 20 : part.height;
        // The second line of the text stands under the first one, not after it.
        if (isTwoLines && what === "sub") continue;
        parts.push({ ...part, height, x, y: 20 - height / 2 });
        const isColumn = part.width > 0 && (what === "title" || what === "sub");
        x += (isColumn ? 160 : part.width) + inner;
      }
      if (isTwoLines) {
        const at = parts.findIndex(({ what }) => what === "title");
        const first = parts[at]!;
        parts[at] = { ...first, y: 4 };
        parts.push({ ...partOf("sub"), x: first.x, y: 22 });
      }
      return parts;
    }
    let y = 0;
    for (const what of wanted) {
      if (what === "button" && isBeside) continue;
      const part = partOf(what);
      const x = what === "button" ? shift : 0;
      parts.push({ ...part, x, y });
      y += part.height + inner;
    }
    if (isBeside) {
      const first = parts.find(({ what }) => what === "title")!;
      parts.push({
        ...button,
        x: 160,
        y: first.y + first.height / 2 - button.height / 2 + between(-1, 1),
      });
    }
    return parts;
  };

  const cards = Array.from({ length: count }, (_, index) => cardOf(index));
  const top = Math.min(...cards[0]!.map(({ y }) => y));
  const end = Math.max(...cards[0]!.map(({ y, height }) => y + height));
  const wide = Math.max(...cards.flat().map(({ x, width }) => x + width));
  const pitch = { x: wide + between(0, 40), y: end - top + outer };
  const missing = pick([
    "none",
    "none",
    "first",
    "last",
    "second",
    "some",
    "last line",
    "one column",
  ]);
  const gone = between(0, across - 1);
  const isMissing = cards.map(
    (_, index) =>
      (missing === "first" && index === 0) ||
      (missing === "last" && index === count - 1) ||
      (missing === "second" && index === 1) ||
      (missing === "last line" && down > 1 && index >= count - across) ||
      (missing === "one column" && across > 1 && index % across === gone) ||
      (missing === "some" && chance(0.4)),
  );
  const hasTree = kind === "table" ? chance(0.5) : chance(0.2);
  const clip = chance(0.25) ? between(4, Math.max(4, Math.floor((end - top) * 0.8))) : 0;

  /** Long titles that run on over the edge of their card, as far as into the next one or beyond. */
  const isRunningOver = !isLined && across > 1 && chance(0.4);
  const over = cards.map(() => (isRunningOver && chance(0.5) ? between(20, 2 * pitch.x) : 0));
  /** A header that stays in place and lies where the title of the first line would be. */
  const isUnderHeader = isLined && down > 1 && chance(0.25);
  const headerShift = pick([-8, -4, -3, -2, 2, 3, 4, 8]);
  /** A heading that stays in place and lies behind the button of the first card. */
  const isOverHeader = !isLined && chance(0.2);

  const elements: Array<PlannerElement> = [];
  const own = new Map<string, ReadonlySet<string>>();
  const add = (part: Omit<Part, "what">, parent?: string) => {
    const ref = `e${elements.length + 1}`;
    elements.push({
      ref,
      role: part.role,
      name: part.name,
      enabled: true,
      focused: false,
      actions: ["press"],
      bounds: { x: part.x, y: part.y, width: part.width, height: part.height },
      ...(parent === undefined ? {} : { parent }),
    });
    return ref;
  };
  const pageRole = pick(["heading", "text", titleRole]);
  const loose = (name: string, x: number, y: number, width = 110) =>
    add({ role: pageRole, name, x, y, width, height: 16 });
  const [left, upper] = [20, 100];
  const before = pick(["none", "one", "every column"]);
  const after = pick(["none", "one", "every column"]);
  const pageGap = chance(0.5) ? inner : between(0, 40);
  if (before === "one") loose("Showing results", left + pick([0, shift]), upper - pageGap - 16);
  if (before === "every column") {
    if (isLined) {
      for (const part of cards[0]!) {
        loose(`Heading ${part.what}`, left + part.x, upper - pageGap - 16, 90);
      }
    } else {
      for (let nth = 0; nth < across; nth++) {
        loose(`Heading ${nth + 1}`, left + nth * pitch.x, upper - pageGap - 16);
      }
    }
  }

  const listOrder = pick(["as seen", "as seen", "button first", "button last", "buttons apart"]);
  const later: Array<() => void> = [];
  cards.forEach((card, index) => {
    const at = {
      x: left + (index % across) * pitch.x,
      y: upper + Math.floor(index / across) * pitch.y,
    };
    const parts = card
      .filter(({ what }) => what !== "button" || !isMissing[index])
      .map((part): Part => {
        if (part.what !== "title") return part;
        return isUnderHeader && index === 0
          ? { ...part, name: HEADER, y: part.y + headerShift }
          : { ...part, width: part.width + over[index]! };
      })
      .flatMap((part) => {
        const y = at.y + part.y;
        // A header that stays in place covers the upper part of the first line.
        const from = index < across ? Math.max(y, upper + clip) : y;
        const height = part.height - (from - y);
        return height < 2 ? [] : [{ ...part, x: at.x + part.x, y: from, height }];
      });
    const seen = parts.toSorted((a, b) => (isLined ? a.x - b.x || a.y - b.y : a.y - b.y));
    const isButton = ({ what }: Part) => what === "button";
    const ordered =
      listOrder === "as seen"
        ? seen
        : listOrder === "button first"
          ? [...seen.filter(isButton), ...seen.filter((part) => !isButton(part))]
          : [...seen.filter((part) => !isButton(part)), ...seen.filter(isButton)];
    const parent = hasTree
      ? add({ role: kind === "table" ? "row" : "group", name: "", ...at, width: wide, height: end })
      : undefined;
    // With one card in each column, what stands over or under the column is about that card too.
    const column = down === 1 ? [`Heading ${index + 1}`, `Footer ${index + 1}`] : [];
    const names = new Set([...card.map(({ name }) => name), ...column]);
    for (const part of ordered) {
      const put = () => {
        // The header is of the page, so the tree does not have it in the row that it lies over.
        const ref = add(part, part.name === HEADER ? undefined : parent);
        if (isButton(part)) own.set(ref, names);
      };
      if (isButton(part) && listOrder === "buttons apart") later.push(put);
      else put();
    }
  });
  for (const put of later) put();
  const first = cards[0]!.find(({ what }) => what === "button");
  if (isOverHeader && first !== undefined) {
    const [x, y] = [left + first.x - 10, upper + first.y + Math.round(first.height / 2) - 8];
    add({ role: "heading", name: HEADER, x, y, width: first.width + 40, height: 16 });
  }
  const under = upper + (down - 1) * pitch.y + end + pageGap;
  if (after === "one") loose("Load more", left + pick([0, shift]), under);
  if (after === "every column") {
    for (let nth = 0; nth < across; nth++) {
      loose(`Footer ${nth + 1}`, left + nth * pitch.x + pick([0, shift]), under);
    }
  }
  const about = [
    kind,
    `${across}x${down}`,
    wanted.join("/"),
    `${button.role} "${button.name}" ${button.width}x${button.height}`,
    `title ${titleRole}, sub ${subRole}, page ${pageRole}`,
    `inner ${inner}, outer ${outer}, page ${pageGap}, shift ${shift}, clip ${clip}`,
    `missing ${missing}, before ${before}, after ${after}, list ${listOrder}`,
    ...(isBeside ? ["button beside the title"] : []),
    ...(isTwoLines ? ["two lines"] : []),
    ...(hasTree ? ["tree"] : []),
    ...(isRunningOver ? [`titles over the edge ${over.join(" ")}`] : []),
    ...(isOverHeader ? ["heading behind the first button"] : []),
    ...(isUnderHeader ? [`first line under a header, shift ${headerShift}`] : []),
  ].join("; ");
  return { kind, about, elements, own };
};

/** The same layouts for the same seed. */
export const drawRowLayouts = (seed: number, count: number): ReadonlyArray<RowLayout> => {
  const random = randomFrom(seed);
  return Array.from({ length: count }, () => drawOne(random));
};
