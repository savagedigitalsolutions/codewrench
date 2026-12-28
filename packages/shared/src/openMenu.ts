/**
 * Whether a menu of an app is open, from a listing of what is on the screen. On Windows one letter
 * presses an item of an open menu, and the listing does not say outright that one is open.
 */

export interface MenuElement {
  readonly ref: string;
  readonly role: string;
  readonly focused: boolean;
  readonly expanded?: boolean | undefined;
  readonly parent?: string | undefined;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

type Bounds = MenuElement["bounds"];

const overlaps = (start: number, size: number, otherStart: number, otherSize: number) =>
  Math.min(start + size, otherStart + otherSize) > Math.max(start, otherStart);
const isShown = ({ width, height }: Bounds) => width > 0 && height > 0;
const isBeside = (one: Bounds, other: Bounds) =>
  overlaps(one.y, one.height, other.y, other.height) &&
  !overlaps(one.x, one.width, other.x, other.width);
const isBelow = (one: Bounds, other: Bounds) =>
  one.y >= other.y + other.height && overlaps(one.x, one.width, other.x, other.width);

/**
 * The menus and menu items of the app itself, and whether they look open. A menu of a web page has
 * no letters, so it is left out. A menu bar alone, whose items stand side by side, is not open.
 */
export function menusShown<Element extends MenuElement>(
  elements: ReadonlyArray<Element>,
): {
  readonly items: ReadonlyArray<Element>;
  readonly isOpen: boolean;
  /** What is in the open menus, or all that is shown where the list does not say which are open. */
  readonly open: ReadonlyArray<Element>;
  /** The items of the menu that opened last, which takes the letters. */
  readonly last: ReadonlyArray<Element>;
} {
  const byRef = new Map(elements.map((element) => [element.ref, element]));
  /** What holds an element, the nearest first. */
  const around = (element: Element): ReadonlyArray<Element> => {
    const found: Element[] = [];
    let at = element.parent === undefined ? undefined : byRef.get(element.parent);
    while (at !== undefined && !found.includes(at)) {
      found.push(at);
      at = at.parent === undefined ? undefined : byRef.get(at.parent);
    }
    return found;
  };
  const menus = elements.flatMap((element) => {
    if (element.role !== "menu" && element.role !== "menu_item") return [];
    const holders = around(element);
    return holders.some(({ role }) => role === "web_area") ? [] : [{ element, holders }];
  });

  const [first] = elements;
  /** What a closed menu holds may be listed, but it is not on the screen. */
  const listed = menus.filter(({ holders }) => !holders.some(({ expanded }) => expanded === false));
  const rows = Map.groupBy(
    listed.filter(({ element }) => element.role === "menu_item" && isShown(element.bounds)),
    ({ element }) => element.parent,
  );
  const stacked = [...rows].filter(([, row]) => {
    const alone = row.filter(
      ({ element }) => !row.some((other) => isBeside(element.bounds, other.element.bounds)),
    );
    return alone.some(({ element }) =>
      alone.some((other) => isBelow(element.bounds, other.element.bounds)),
    );
  });
  const opened = listed.filter(
    ({ element, holders }) =>
      stacked.some(([parent]) => parent === element.parent) ||
      holders.some(({ role }) => role === "menu_item") ||
      // A menu that opened is a window of its own, listed beside the one it belongs to.
      (first?.role === "window" && (holders.at(-1) ?? element).ref !== first.ref),
  );
  const isOpen =
    opened.length > 0 || menus.some(({ element }) => element.focused || element.expanded === true);
  const open = opened.length > 0 ? opened : listed;
  /** What holds the rows that another menu opened from. */
  const outer = new Set(
    open.flatMap(({ holders }) =>
      holders.filter(({ role }) => role === "menu_item").map(({ parent }) => parent),
    ),
  );
  return {
    items: menus.map(({ element }) => element),
    isOpen,
    open: open.map(({ element }) => element),
    last: open
      .filter(({ element }) => element.role === "menu_item" && !outer.has(element.parent))
      .map(({ element }) => element),
  };
}
