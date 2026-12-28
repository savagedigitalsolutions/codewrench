import { describe, expect, it } from "vite-plus/test";

import { type MenuElement, menusShown } from "./openMenu.ts";

const element = (ref: string, role: string, more: Partial<MenuElement> = {}): MenuElement => ({
  ref,
  role,
  focused: false,
  bounds: { x: 0, y: 0, width: 60, height: 20 },
  ...more,
});
const at = (x: number, y: number) => ({ bounds: { x, y, width: 60, height: 20 } });

const window = element("w", "window");
const bar = element("bar", "menu", { parent: "w" });
const file = element("file", "menu_item", { parent: "bar", ...at(0, 0) });
const edit = element("edit", "menu_item", { parent: "bar", ...at(60, 0) });
const isOpen = (...elements: ReadonlyArray<MenuElement>) => menusShown(elements).isOpen;

describe("whether a menu is open", () => {
  it("is not with only a menu bar", () => {
    expect(isOpen()).toBe(false);
    expect(isOpen(window)).toBe(false);
    expect(isOpen(window, bar, file)).toBe(false);
    expect(isOpen(window, bar, file, edit)).toBe(false);
  });

  it("is not with a bar whose items take two rows", () => {
    const wide = [0, 60, 120].map((x) =>
      element(`one-${x}`, "menu_item", { parent: "bar", ...at(x, 0) }),
    );
    const second = [0, 60].map((x) =>
      element(`two-${x}`, "menu_item", { parent: "bar", ...at(x, 20) }),
    );
    expect(isOpen(window, bar, ...wide, ...second)).toBe(false);
  });

  it("is with items below one another", () => {
    const below = element("print", "menu_item", { parent: "bar", ...at(0, 20) });
    expect(isOpen(window, bar, file, below)).toBe(true);
  });

  it("is with an item that is expanded, has the focus or holds another", () => {
    expect(isOpen(window, bar, { ...file, expanded: true })).toBe(true);
    expect(isOpen(window, bar, { ...file, focused: true })).toBe(true);
    const inside = element("save", "menu_item", { parent: "file" });
    expect(isOpen(window, bar, file, inside)).toBe(true);
    expect(isOpen(window, bar, { ...file, expanded: false }, inside)).toBe(false);
  });

  it("is with a menu beside the window", () => {
    expect(isOpen(window, element("m", "menu"))).toBe(true);
    expect(
      isOpen(window, element("popup", "window"), element("m", "menu", { parent: "popup" })),
    ).toBe(true);
  });

  it("does not hang on elements that hold each other", () => {
    const one = element("a", "menu_item", { parent: "b" });
    const two = element("b", "menu_item", { parent: "a" });
    expect(isOpen(window, one, two)).toBe(true);
  });
});

it("tells the open menu from the bar and from the menu it opened from", () => {
  const refs = (...elements: ReadonlyArray<MenuElement>) => {
    const { open, last } = menusShown(elements);
    return [open, last].map((found) => found.map(({ ref }) => ref));
  };
  const save = element("save", "menu_item", { parent: "file", ...at(0, 20) });
  const share = element("share", "menu_item", { parent: "file", ...at(0, 40) });
  const mail = element("mail", "menu_item", { parent: "share", ...at(60, 40) });
  expect(refs(window, bar, file, edit)).toEqual([
    ["bar", "file", "edit"],
    ["file", "edit"],
  ]);
  expect(refs(window, bar, file, edit, save, share)).toEqual([
    ["save", "share"],
    ["save", "share"],
  ]);
  expect(refs(window, bar, file, edit, save, share, mail)).toEqual([
    ["save", "share", "mail"],
    ["mail"],
  ]);
});

it("leaves out the menus of a web page", () => {
  const web = element("web", "web_area", { parent: "w" });
  const inPage = element("m", "menu", { parent: "web" });
  const item = element("i", "menu_item", { parent: "m", focused: true });
  expect(menusShown([window, web, inPage, item])).toMatchObject({ items: [], isOpen: false });
  expect(menusShown([window, web, inPage, item, bar, file]).items).toEqual([bar, file]);
});
