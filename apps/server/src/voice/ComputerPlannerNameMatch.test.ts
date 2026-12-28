import { describe, expect, it } from "@effect/vitest";

import type { PlannerAction, PlannerElement } from "./ComputerPlannerActions.ts";
import { namedInstead } from "./ComputerPlannerNameMatch.ts";

const element = (
  ref: string,
  name: string,
  extra: Partial<PlannerElement> = {},
): PlannerElement => ({
  ref,
  role: "link",
  name,
  bounds: { x: 0, y: 0, width: 10, height: 10 },
  enabled: true,
  focused: false,
  actions: ["press"],
  ...extra,
});
const field = element("e9", "Search", { role: "text_field", actions: ["focus", "set_text"] });
const other = element("e8", "Overview");
const press = (ref: string): PlannerAction => ({ action: "press_element", ref });
/** The control that is named instead of what the action is about. */
const named = (
  request: string,
  elements: ReadonlyArray<PlannerElement>,
  action: PlannerAction = press("e8"),
) =>
  namedInstead(action, request, {
    os: "macos",
    app: "Notes",
    title: "Notes",
    elements: [...elements, other, field],
    truncated: false,
    windows: [],
  })?.name ?? null;

describe("namedInstead", () => {
  it("reads over accents, spelling and what a name sounds like", () => {
    const people = [element("e1", "Zoë Lindqvist"), element("e2", "Piotr Łukasik")];
    expect(named("zoe lindquist please", people)).toBe("Zoë Lindqvist");
    expect(named("piotr lukasik", people)).toBe("Piotr Łukasik");
    expect(named("Show me Marta Gauthier", [element("e1", "Marta Gotye")])).toBe("Marta Gotye");
  });

  it("takes another spelling for people only, next to a part that fits as it is", () => {
    expect(named("Show me Gauthier", [element("e1", "Marta Gotye")])).toBeNull();
    // Close words count for people only: "last" is not "List".
    expect(named("the last picture", [element("e1", "List picture view")])).toBeNull();
    expect(named("redo", [element("e1", "Read")])).toBeNull();
  });

  it("reads numbers that were said in words", () => {
    const orders = [element("e1", "Order #519"), element("e2", "Order #520")];
    expect(named("order five nineteen I mean", orders)).toBe("Order #519");
    expect(named("order five twenty", orders)).toBe("Order #520");
    const versions = [element("e1", "Python 3.1"), element("e2", "Python 3.10")];
    expect(named("python three point one", versions)).toBe("Python 3.1");
    expect(named("table twenty one", [element("e1", "Table 21"), element("e2", "Table 20")])).toBe(
      "Table 21",
    );
  });

  it("finds a control that has to be scrolled to first", () => {
    const below = element("e1", "Handwritten", {
      bounds: { x: 0, y: 9000, width: 10, height: 10 },
    });
    expect(named("show the handwritten ones", [below])).toBe("Handwritten");
  });

  it("steps in for a name that is typed into a field, not for a shortcut", () => {
    const people = [element("e1", "Ada Byron")];
    const typed: PlannerAction = { action: "set_element_text", ref: "e9", text: "Ada Byron" };
    expect(named("ada byron", people, typed)).toBe("Ada Byron");
    const save = [element("e1", "Save")];
    expect(named("save it", save, { action: "press_keys", keys: "cmd+s" })).toBeNull();
  });

  it("leaves out words that many controls share", () => {
    const rows = ["Spring", "Summer", "Autumn", "Winter"].map((season, nth) =>
      element(`e${nth + 1}`, `${season} invoice`),
    );
    expect(named("the invoice", rows)).toBeNull();
    expect(named("the winter invoice", rows)).toBe("Winter invoice");
  });

  it("says nothing when two controls fit as well", () => {
    const twins = [element("e1", "Sam Reyes"), element("e2", "Sam Okafor")];
    expect(named("show Sam", twins)).toBeNull();
    expect(named("show Sam Okafor", twins)).toBe("Sam Okafor");
    const same = [element("e1", "Budget"), element("e2", "Budget")];
    expect(named("the budget", same)).toBeNull();
  });

  it("takes a row and the link in it for one control", () => {
    const row = element("e1", "Budget", { role: "row" });
    const link = element("e2", "Budget", { parent: "e1" });
    expect(named("the budget", [row, link])).toBe("Budget");
    expect(named("the budget", [row, link], press("e1"))).toBeNull();
    expect(named("the budget", [row, link], press("e2"))).toBeNull();
  });

  it("leaves an action alone that is about the name, or about a word the name leaves out", () => {
    const rows = [element("e1", "Budget"), element("e2", "Delete row")];
    expect(named("the budget", rows, press("e1"))).toBeNull();
    expect(named("delete the budget", rows, press("e2"))).toBeNull();
  });

  it("never points at a control that is off or holds a secret", () => {
    expect(named("the budget", [element("e1", "Budget", { enabled: false })])).toBeNull();
    expect(named("the budget", [element("e1", "Budget", { secure: true })])).toBeNull();
  });

  it("leaves every way of holding back or looking around alone", () => {
    const rows = [element("e1", "Budget")];
    const held: ReadonlyArray<PlannerAction> = [
      { action: "ask", say: "Which one?" },
      { action: "confirm", ref: "e8", say: "Open it?" },
      { action: "done" },
      { action: "list_windows" },
      { action: "focus_window", windowId: "w1" },
    ];
    for (const action of held) expect(named("the budget", rows, action)).toBeNull();
    expect(named("the budget", rows)).toBe("Budget");
  });
});
