import type { PlannerElement } from "./ComputerPlannerActions.ts";

/**
 * Finds the text of the row, the card or the form line that a control stands in, for a control
 * without a name and for one that shares its name with others. Two things can show it: the tree, and
 * in a list the text on the line of the control when it comes back at the same place on every line.
 * A text over or under a control shows nothing, however near: in a stack of cards it may be the end
 * of one card or the start of the next. Where two rows could be meant, there is no answer, because a
 * wrong row is worse than none.
 */

/** Pixels that two things at one place may be apart. */
const NEAR = 4;
/** How much of a form line may lie between the label and the field. */
const LABEL_GAP = 40;
/** A pair says little about a pattern, so there the text has to be close by. */
const PAIR_GAP = 160;
/** A part of the tree with more in it than this is a panel, not a row. */
const MOST_IN_A_ROW = 40;
const MOST_TEXT = 160;
/** What the model reads of a row, in letters: of all its texts and of one of them. */
const MOST_OF_A_ROW = 60;
const MOST_OF_A_TEXT = 48;
/** A picture no larger than this is an icon, and its name says what the icon is. */
const ICON = 32;

/** What a row is known by. The other things in it are mostly what one can do with the row. */
const WORDS = /^(text|heading|cell|link|row|list_item|image)$/u;
/** One of several to choose from. The one next to it is another choice, not a label. */
const CHOICES = /^(radio|checkbox|tab|menu_item)$/u;
const ROWS = /^(row|list_item|menu_item)$/u;
const FIELDS = /^(text_field|text_area|combo_box|slider)$/u;

type Side = "left" | "right";
type Bounds = PlannerElement["bounds"];

const right = (box: Bounds) => box.x + box.width;
const bottom = (box: Bounds) => box.y + box.height;
const middle = (box: Bounds) => box.y + box.height / 2;
const isNear = (a: number, b: number) => Math.abs(a - b) <= NEAR;
const isShown = ({ bounds }: PlannerElement) => bounds.width > 0 && bounds.height > 0;
const isOnLine = (a: Bounds, b: Bounds) =>
  (middle(a) >= b.y && middle(a) <= bottom(b)) || (middle(b) >= a.y && middle(b) <= bottom(a));
const isInColumn = (a: Bounds, b: Bounds) => a.x < right(b) && b.x < right(a);
const nameOf = (element: PlannerElement) => element.name.replace(/\s+/gu, " ").trim();
const inReadingOrder = (a: PlannerElement, b: PlannerElement) =>
  a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y;

/** On which side of a control something on its line stands, and how far away. */
const standing = (other: Bounds, control: Bounds): { side: Side; gap: number } | null => {
  if (!isOnLine(other, control)) return null;
  if (other.x >= right(control) - NEAR) return { side: "right", gap: other.x - right(control) };
  if (right(other) <= control.x + NEAR) return { side: "left", gap: control.x - right(other) };
  return null;
};

interface Place {
  readonly twin: PlannerElement;
  readonly text: PlannerElement;
  readonly side: Side;
  readonly gap: number;
}

/** One text per control, all standing in the same way from their own control. */
type Column = ReadonlyMap<PlannerElement, PlannerElement>;

/** Says something about the row: not one word that comes back in most of them. */
const tellsApart = (column: Column) => {
  const names = [...column.values()].map(nameOf);
  const counts = Map.groupBy(names, (name) => name);
  const most = Math.max(...[...counts.values()].map((same) => same.length));
  return counts.size > 1 && most <= Math.max(1, names.length / 2);
};

const textOfRow = (
  texts: ReadonlyArray<PlannerElement>,
  own: PlannerElement,
): ReadonlyArray<string> => {
  const others = texts.filter(
    (text) => nameOf(text) !== nameOf(own) && !(CHOICES.test(own.role) && text.role === own.role),
  );
  return [...new Set(others.filter(({ role }) => WORDS.test(role)).map(nameOf))].map((name) =>
    name.slice(0, MOST_TEXT),
  );
};

/** Leaves out what most of the rows say, such as "by" or a button that every row has. */
const withoutCommon = (rows: ReadonlyMap<PlannerElement, ReadonlyArray<string>>) => {
  const counts = Map.groupBy([...rows.values()].flat(), (name) => name);
  const most = Math.max(1, rows.size / 2);
  return new Map(
    [...rows].map(([element, row]) => [
      element,
      row.filter((name) => counts.get(name)!.length <= most),
    ]),
  );
};

/** Whether both texts begin or end at one distance from their control, at the same height. */
const isAtSamePlace = (one: Place, other: Place) => {
  const [a, b, c, d] = [one.text.bounds, one.twin.bounds, other.text.bounds, other.twin.bounds];
  return (
    isNear(a.y - b.y, c.y - d.y) &&
    (isNear(a.x - b.x, c.x - d.x) || isNear(right(a) - right(b), right(c) - right(d)))
  );
};

/**
 * Whether the text stands and measures just as the one on some other line. The first line of a list
 * may lie under a header that stays in place, and that header is then read instead of the text.
 */
const isAsElsewhere = (one: Place, column: ReadonlyArray<Place>) =>
  column.some((other) => {
    const [a, b, c, d] = [one.text.bounds, one.twin.bounds, other.text.bounds, other.twin.bounds];
    const isSame = (x: number, y: number) => Math.abs(x - y) < 0.5;
    return (
      other !== one &&
      isSame(a.height, c.height) &&
      isSame(a.y - b.y, c.y - d.y) &&
      isSame(b.height, d.height) &&
      (isSame(a.x - b.x, c.x - d.x) || isSame(right(a) - right(b), right(c) - right(d)))
    );
  });

/** Lines that stand this far from the next ones are a row of their own. */
const ROW_GAP = 16;

const around = (parts: ReadonlyArray<PlannerElement>): Bounds => {
  const x = Math.min(...parts.map(({ bounds }) => bounds.x));
  const y = Math.min(...parts.map(({ bounds }) => bounds.y));
  return {
    x,
    y,
    width: Math.max(...parts.map(({ bounds }) => right(bounds))) - x,
    height: Math.max(...parts.map(({ bounds }) => bottom(bounds))) - y,
  };
};

const isInside = (a: Bounds, b: Bounds) =>
  a.x >= b.x - 1 && a.y >= b.y - 1 && right(a) <= right(b) + 1 && bottom(a) <= bottom(b) + 1;

/**
 * Whether the list has the texts in the places that the screen shows them in: each just before its
 * own control, or each just after it. A list that has all the texts first says nothing about it.
 */
const isInListOrder = (column: Column, shown: ReadonlyArray<PlannerElement>) => {
  const places = [...column.keys()].map((twin) => shown.indexOf(twin)).toSorted((a, b) => a - b);
  const steps = [...column].map(([twin, text]) => {
    const at = shown.indexOf(text);
    return {
      before: places.filter((place) => place < at).length,
      own: places.indexOf(shown.indexOf(twin)),
    };
  });
  return (
    steps.every(({ before }) => before === steps[0]!.before) ||
    steps.every(({ before, own }) => before === own) ||
    steps.every(({ before, own }) => before === own + 1)
  );
};

/**
 * The rows of one kind of control, such as all the Play buttons of one size. Only for a list of
 * them, one under the other with one on each line: only there do lines and rows have to be the same.
 */
const rowsByPosition = (
  twins: ReadonlyArray<PlannerElement>,
  namesakes: ReadonlyArray<PlannerElement>,
  texts: ReadonlyArray<PlannerElement>,
  shown: ReadonlyArray<PlannerElement>,
): ReadonlyMap<PlannerElement, ReadonlyArray<PlannerElement>> => {
  const isRepeated = (along: (a: Bounds, b: Bounds) => boolean) =>
    twins.some((twin) =>
      namesakes.some((other) => other !== twin && along(other.bounds, twin.bounds)),
    );
  if (isRepeated(isOnLine) || !isRepeated(isInColumn)) return new Map();
  const places = new Map(
    twins.map((twin) => [
      twin,
      texts.flatMap((text): ReadonlyArray<Place> => {
        const at = standing(text.bounds, twin.bounds);
        return at === null ? [] : [{ twin, text, ...at }];
      }),
    ]),
  );
  const isLike = (place: Place, model: Place) =>
    place.side === model.side &&
    place.text.role === model.text.role &&
    // A small text along a tall control is on some other line than the control's own.
    Math.abs(middle(place.text.bounds) - middle(place.twin.bounds)) <=
      Math.max(place.text.bounds.height, NEAR) &&
    isAtSamePlace(place, model);
  /** Every column of texts that all of these controls have at one and the same place on their line. */
  const columnsOf = (some: ReadonlyArray<PlannerElement>) =>
    places.get(some[0]!)!.flatMap((model): ReadonlyArray<ReadonlyArray<Place>> => {
      const column = some.map((twin) => places.get(twin)!.filter((place) => isLike(place, model)));
      return column.every((fits) => fits.length === 1) ? [column.flat()] : [];
    });
  const columns = columnsOf(twins);
  /**
   * A tall button may reach from its own line to the first line of the next row. With more than one
   * line of text along it, they are one row only when they stand well apart from the lines around.
   */
  const isOneRow = ({ twin, text }: Place) => {
    const stack = shown.filter(
      (other) =>
        nameOf(other) !== "" &&
        isInColumn(other.bounds, text.bounds) &&
        !isInside(text.bounds, other.bounds) &&
        !isInside(other.bounds, text.bounds),
    );
    const along = stack.filter(
      ({ bounds }) =>
        Math.min(bottom(bounds), bottom(twin.bounds)) - Math.max(bounds.y, twin.bounds.y) > NEAR,
    );
    if (along.length === 0) return true;
    const row = around([text, ...along]);
    return stack.every(
      ({ bounds }) =>
        isInside(bounds, row) ||
        Math.max(row.y - bottom(bounds), bounds.y - bottom(row)) >= ROW_GAP,
    );
  };
  /**
   * On one line of a grid stand the titles of several cards, and those next to them may have no
   * button. Then the title of its own card is nearer or on the other side, at the same place in
   * each line, so of one kind of text only the nearest counts. The cells of a table are of one row.
   */
  const isOfThisCard = (column: ReadonlyArray<Place>) => {
    const { role } = column[0]!.text;
    if (role === "cell") return true;
    // A long title of its own may lie over the control, and then it stands on neither side of it.
    const isUnderOne = column.some(({ twin }) =>
      texts.some(
        ({ role: other, bounds }) =>
          other === role &&
          isOnLine(bounds, twin.bounds) &&
          standing(bounds, twin.bounds) === null &&
          !isInside(bounds, twin.bounds),
      ),
    );
    if (isUnderOne) return false;
    const inDoubt = column.flatMap(({ twin, text, side, gap }) =>
      places
        .get(twin)!
        .filter(
          (other) => other.text.role === text.role && (other.side !== side || other.gap < gap),
        ),
    );
    return !inDoubt.some((one) => {
      const same = inDoubt.filter((other) => isAtSamePlace(one, other));
      return new Set(same.map(({ twin }) => twin)).size >= column.length / 2;
    });
  };
  const kept = columns.filter((column) => {
    const pairs: Column = new Map(column.map(({ twin, text }) => [twin, text]));
    return (
      new Set(pairs.values()).size === pairs.size &&
      tellsApart(pairs) &&
      isInListOrder(pairs, shown) &&
      (twins.length > 2 || column.every(({ gap }) => gap <= PAIR_GAP)) &&
      isOfThisCard(column) &&
      column.every(isOneRow)
    );
  });
  const byHeight = twins.toSorted((a, b) => a.bounds.y - b.bounds.y);
  /** The first or last line with something else at the place of a text that the others have. */
  const isCovered = (twin: PlannerElement) => {
    if (twin !== byHeight[0] && twin !== byHeight.at(-1)) return false;
    const others = twins.filter((other) => other !== twin);
    return (
      kept.some((column) => !isAsElsewhere(column[twins.indexOf(twin)]!, column)) ||
      (others.length > 1 &&
        columnsOf(others).some(
          ([model]) => !places.get(twin)!.some((place) => isLike(place, model!)),
        ))
    );
  };
  return new Map(
    twins.map((twin, index) => [
      twin,
      isCovered(twin) ? [] : kept.map((column) => column[index]!.text).toSorted(inReadingOrder),
    ]),
  );
};

/**
 * Whether the rows hold more than was read of them: texts on or between the lines that say something
 * else in each, such as titles over the lines. The owner may go by one of those.
 */
const isReadInPart = (
  rows: ReadonlyMap<PlannerElement, ReadonlyArray<PlannerElement>>,
  texts: ReadonlyArray<PlannerElement>,
) => {
  const read = new Set([...rows.keys(), ...[...rows.values()].flat()]);
  const box = around([...read]);
  const unread = texts.filter(
    (text) =>
      !read.has(text) &&
      ((isInColumn(text.bounds, box) &&
        text.bounds.y < bottom(box) &&
        bottom(text.bounds) > box.y) ||
        [...rows.keys()].some((twin) => isOnLine(text.bounds, twin.bounds))),
  );
  return [...Map.groupBy(unread, nameOf).values()].some(
    (same) => same.length <= Math.max(1, rows.size / 2),
  );
};

/** The label of a field without a name: right before it on its line. */
const labelOf = (field: PlannerElement, shown: ReadonlyArray<PlannerElement>) => {
  const { bounds } = field;
  const before = shown
    .filter((other) => other !== field && standing(other.bounds, bounds)?.side === "left")
    .toSorted((a, b) => right(b.bounds) - right(a.bounds))[0];
  return before?.role === "text" &&
    nameOf(before).endsWith(":") &&
    bounds.x - right(before.bounds) <= LABEL_GAP
    ? before
    : undefined;
};

/**
 * The title that a control lies in, as in the bar on top of a box. None when two of them share it,
 * and none unless each title on that line has one such control, no title there lies over another and
 * each such control on the screen, two at least, has a title: it may be a long one, which runs on into the next box,
 * or that of the page, which stays in place while the boxes move under it.
 */
const titleAround = (
  control: PlannerElement,
  namesakes: ReadonlyArray<PlannerElement>,
  shown: ReadonlyArray<PlannerElement>,
) => {
  if (CHOICES.test(control.role) || namesakes.length < 2) return undefined;
  const isIn = ({ bounds: a }: PlannerElement, { bounds: b }: PlannerElement) =>
    a.x >= b.x && right(a) <= right(b) && isNear(middle(a), middle(b));
  const titles = shown.filter(
    (other) => other.role === "heading" && isOnLine(other.bounds, control.bounds),
  );
  const title = titles.find((other) => isIn(control, other));
  return title !== undefined &&
    !nameOf(control).includes(nameOf(title)) &&
    titles.every(
      (other) =>
        namesakes.filter((twin) => isIn(twin, other)).length === 1 &&
        !titles.some((next) => next !== other && isInColumn(next.bounds, other.bounds)),
    ) &&
    namesakes.every((twin) => shown.some((other) => other.role === "heading" && isIn(twin, other)))
    ? title
    : undefined;
};

/**
 * The texts of the row for each control that needs them, by ref, the most telling text first as far
 * as the screen shows it. The refs in `inPart` are of rows that hold more than could be read.
 */
export const readRows = (
  elements: ReadonlyArray<PlannerElement>,
  isControl: (element: PlannerElement) => boolean,
): {
  readonly rows: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly inPart: ReadonlySet<string>;
} => {
  const inPart = new Set<string>();
  const rows = new Map<string, ReadonlyArray<string>>();
  const byRef = new Map(elements.map((element) => [element.ref, element]));
  const childrenOf = Map.groupBy(elements, (element) => element.parent);
  /** A thing and all in it, but not what is in the things of the kind to stop at. */
  const within = (top: PlannerElement, stop?: RegExp): ReadonlyArray<PlannerElement> => {
    const found: Array<PlannerElement> = [];
    const open = [top];
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
      if (found.length > MOST_IN_A_ROW) break;
      found.push(next);
      const inside = childrenOf.get(next.ref) ?? [];
      open.push(...inside.filter(({ role }) => stop?.test(role) !== true).toReversed());
    }
    return found;
  };
  const isWord = (element: PlannerElement) => {
    const name = nameOf(element);
    const { width, height } = element.bounds;
    if (element.role === "image" && isShown(element) && width <= ICON && height <= ICON) {
      return false;
    }
    return (
      /[\p{L}\p{N}]{2}|\p{N}/u.test(name) && (element.role !== "text" || name.length <= MOST_TEXT)
    );
  };
  const isText = (element: PlannerElement) => WORDS.test(element.role) && isWord(element);
  const shown = elements.filter((element) => isShown(element) && element.role !== "web_area");
  const texts = shown.filter(isText);

  /** The row as the tree has it: the nearest row, or the part of a list that holds only this one. */
  const byTree = (
    element: PlannerElement,
    namesakes: ReadonlySet<PlannerElement>,
  ): ReadonlyArray<string> => {
    if (ROWS.test(element.role)) {
      return textOfRow(
        within(element, ROWS).filter((other) => other !== element && isText(other)),
        element,
      );
    }
    let top = element;
    let cell: PlannerElement | undefined;
    for (let next = byRef.get(element.parent ?? ""); next !== undefined;) {
      const inside = within(next);
      if (inside.some((other) => other !== element && namesakes.has(other))) break;
      // The button that closes a tab is in the tab.
      if (next.role === "tab" && nameOf(next) !== "") return [nameOf(next)];
      if (ROWS.test(next.role) && nameOf(next) !== "") {
        const said = cell === undefined ? [] : within(cell).filter(isText);
        return textOfRow(
          [...said.filter((other) => other !== cell && other !== element), next],
          element,
        );
      }
      if (inside.length > MOST_IN_A_ROW || FIELDS.test(next.role)) break;
      top = next;
      if (next.role === "cell") cell = next;
      if (ROWS.test(next.role)) break;
      next = byRef.get(next.parent ?? "");
    }
    if (top === element) return [];
    const inside = within(top).filter(
      (other) => other !== element && isText(other) && (isShown(other) || !isShown(element)),
    );
    if (top.role === "cell") {
      const line = (childrenOf.get(top.parent) ?? []).filter(
        (other) => other.role === "cell" && other !== top && isOnLine(other.bounds, top.bounds),
      );
      // With a namesake in another cell of the line, only what the cell itself says is its own.
      const isShared = line.some((cell) => within(cell).some((other) => namesakes.has(other)));
      const own = inside.filter((other) => other !== top);
      const titles = own.filter(({ role }) => role === "heading");
      return textOfRow([...titles, ...(isShared ? [] : line), ...own], element);
    }
    if (ROWS.test(top.role)) return textOfRow(inside, element);
    // Not called a row, but one of several of a kind, most of which hold one of these controls.
    const like = (childrenOf.get(top.parent) ?? []).filter(
      ({ role, bounds }) =>
        role === top.role &&
        (isNear(bounds.width, top.bounds.width) || isNear(bounds.height, top.bounds.height)),
    );
    const alike = like.filter((other) => within(other).some((entry) => namesakes.has(entry)));
    if (alike.length < 2 || alike.length < like.length / 2) return [];
    const titles = inside.filter(({ role }) => role === "heading");
    return textOfRow(
      [...titles, ...inside].filter(({ role }) => role !== element.role),
      element,
    );
  };

  const groups = Map.groupBy(
    elements.filter((element) => isControl(element) && element.role !== "web_area"),
    (element) => `${element.role}:${nameOf(element)}`,
  );
  for (const group of groups.values()) {
    const isNameless = nameOf(group[0]!) === "";
    if (group.length < 2 && !isNameless) continue;
    const namesakes = new Set(group);
    const found = new Map<PlannerElement, ReadonlyArray<string>>();
    const open = group.filter((element) => {
      const row = byTree(element, namesakes);
      if (row.length > 0) found.set(element, row);
      return row.length === 0 && isShown(element);
    });
    const visible = group.filter(isShown);
    const titled = open.flatMap((element) => {
      const title = titleAround(element, visible, shown);
      return title === undefined || !isWord(title)
        ? []
        : [[element, textOfRow([title], element)] as const];
    });
    // Controls of one size are one kind. The same word elsewhere, in another size, is another.
    const left = new Set(open);
    for (const element of open) {
      if (!left.has(element)) continue;
      const kind = [...left].filter(
        ({ bounds }) =>
          isNear(bounds.height, element.bounds.height) &&
          isNear(bounds.width, element.bounds.width),
      );
      for (const twin of kind) left.delete(twin);
      if (kind.length < 2) continue;
      const beside = rowsByPosition(
        kind,
        visible,
        texts.filter((text) => text.role !== element.role),
        shown,
      );
      const isInPart =
        [...beside.values()].some((parts) => parts.length > 0) && isReadInPart(beside, texts);
      for (const twin of kind) {
        const parts = beside.get(twin) ?? [];
        const row = textOfRow([...parts.filter(({ role }) => role === "heading"), ...parts], twin);
        if (row.length > 0) found.set(twin, row);
        if (isInPart) inPart.add(twin.ref);
      }
    }
    for (const [element, row] of titled) if (!found.has(element)) found.set(element, row);
    for (const [element, row] of withoutCommon(found)) {
      if (row.length > 0) rows.set(element.ref, row);
    }
    if (!isNameless || !FIELDS.test(group[0]!.role)) continue;
    for (const field of open) {
      const label = rows.has(field.ref) ? undefined : labelOf(field, shown);
      if (label !== undefined) rows.set(field.ref, [nameOf(label)]);
    }
  }
  return { rows, inPart };
};

/** The texts of the rows alone, for whoever only shows them. */
export const findRows = (...from: Parameters<typeof readRows>) => readRows(...from).rows;

/** So much of the row as tells it apart at a glance: its first texts, the telling ones first. */
export const shortRow = (row: ReadonlyArray<string>): string => {
  const kept: Array<string> = [];
  for (const text of row) {
    const line =
      text.length > MOST_OF_A_TEXT ? `${text.slice(0, MOST_OF_A_TEXT - 1).trimEnd()}…` : text;
    if (kept.some((other) => other.includes(line))) continue;
    if (kept.length > 0 && kept.join(", ").length + 2 + line.length > MOST_OF_A_ROW) break;
    kept.push(line);
  }
  return kept.join(", ");
};
