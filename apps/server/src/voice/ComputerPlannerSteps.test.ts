import { describe, expect, it } from "@effect/vitest";

import type { PlannerAction, PlannerElement, PlannerScreen } from "./ComputerPlannerActions.ts";
import {
  asQuickAnswer,
  carryOver,
  effectsOf,
  historyOf,
  mayRepeat,
  questionFor,
  tryOf,
} from "./ComputerPlannerSteps.ts";
import { control, press } from "./ComputerPlannerScreen.testkit.ts";

const screen = (
  elements: ReadonlyArray<PlannerElement>,
  more: Partial<PlannerScreen> = {},
): PlannerScreen => ({
  snapshot: "s1",
  os: "macos",
  app: "Notes",
  title: "Groceries",
  elements,
  truncated: false,
  windows: [],
  ...more,
});
const at = (y: number) => ({ bounds: { x: 0, y, width: 10, height: 10 } });
const keys = (pressed: string): PlannerAction => ({ action: "press_keys", keys: pressed });

describe("asQuickAnswer", () => {
  it("is no answer without an action", () => {
    expect(asQuickAnswer({ ok: false, reason: "bad_reply" })).toEqual({
      action: null,
      chances: [],
    });
  });
});

describe("tryOf", () => {
  const before = screen([control("e1", "Bold")]);

  it("knows the same action on the same screen under another ref", () => {
    expect(tryOf(press("e9"), screen([control("e9", "Bold")]))).toBe(tryOf(press("e1"), before));
  });

  it("tells another action and a changed screen apart", () => {
    const two = screen([control("e1", "Bold"), control("e2", "Italic")]);
    expect(tryOf(press("e2"), two)).not.toBe(tryOf(press("e1"), two));
    expect(tryOf(press("e1"), two)).not.toBe(tryOf(press("e1"), before));
  });
});

describe("carryOver", () => {
  const before = screen([control("e1", "Bold")]);

  it("finds the same control again under its new ref", () => {
    const after = screen([control("e3", "Italic"), control("e4", "Bold", at(50))]);
    expect(carryOver(press("e1"), before, after, false)).toEqual(press("e4"));
  });

  it("gives up when the control has another name, state or app", () => {
    const others = [
      screen([control("e1", "Delete")]),
      screen([control("e1", "Bold", { enabled: false })]),
      screen([control("e1", "Bold")], { app: "Mail" }),
      screen([control("e1", "Bold")], { title: "Another note" }),
    ];
    for (const after of others) expect(carryOver(press("e1"), before, after, false)).toBeNull();
  });

  it("tells twins apart by where they are, and gives up when they moved", () => {
    const twins = screen([control("e1", "Open", at(0)), control("e2", "Open", at(20))]);
    const same = screen([control("e7", "Open", at(0)), control("e8", "Open", at(20))]);
    const moved = screen([control("e7", "Open", at(5)), control("e8", "Open", at(25))]);
    expect(carryOver(press("e2"), twins, same, false)).toEqual(press("e8"));
    expect(carryOver(press("e2"), twins, moved, false)).toBeNull();
    // One of the two is left: nobody can say which.
    expect(carryOver(press("e2"), twins, screen([control("e7", "Open", at(0))]), false)).toBeNull();
  });

  it("lets a page's title change at the same address, but not while the owner is asked", () => {
    const address = "https://example.com/";
    const page = screen([control("e1", "Bold")], { address, title: "Inbox (1)" });
    const later = screen([control("e1", "Bold")], { address, title: "Inbox (2)" });
    expect(carryOver(press("e1"), page, later, false)).toEqual(press("e1"));
    expect(carryOver(press("e1"), page, later, true)).toBeNull();
    const elsewhere = { ...page, address: "https://example.com/other" };
    expect(carryOver(press("e1"), page, elsewhere, false)).toBeNull();
  });

  const mail = (elements: ReadonlyArray<PlannerElement>) =>
    screen(elements, { app: "Mail", title: "Invoice" });
  const text = (ref: string, name: string) => control(ref, name, { role: "text", actions: [] });

  it("asks again when anything else on the screen says something else", () => {
    const late = "For the wedding on Saturday, as agreed with everybody. ".repeat(3);
    const field = (value: string) => control("e2", "To", { role: "text_field", value });
    const pairs = [
      [text("e2", "Pay Anna $10"), text("e2", "Pay Bob $9,000")],
      [text("e2", `${late}$10`), text("e2", `${late}$9,000`)],
      [field("anna@example.com"), field("bob@example.com")],
    ] as const;
    for (const [was, is] of pairs) {
      const from = mail([control("e1", "Pay"), was]);
      const to = mail([control("e1", "Pay"), is]);
      expect(carryOver(press("e1"), from, to, true)).toBeNull();
      expect(carryOver(press("e1"), from, from, true)).toEqual(press("e1"));
      // A press that needs no yes is not held up by a text that changes by itself.
      expect(carryOver(press("e1"), from, to, false)).toEqual(press("e1"));
    }
  });

  it("presses nothing once something else is selected, asked or not", () => {
    const list = (chosen: string) =>
      mail([
        control("e1", "Archive"),
        ...["Anna", "Bob"].map((name, index) =>
          control(`e${index + 2}`, name, { role: "row", selected: name === chosen }),
        ),
      ]);
    for (const isAsked of [true, false]) {
      expect(carryOver(press("e1"), list("Anna"), list("Bob"), isAsked)).toBeNull();
      expect(carryOver(press("e1"), list("Anna"), list("Anna"), isAsked)).toEqual(press("e1"));
    }
  });

  it("does not take a browser tab that counts messages for another selection", () => {
    const page = (count: number) =>
      screen(
        [control("e1", "Bold"), control("e2", `Inbox (${count})`, { role: "tab", selected: true })],
        { address: "https://example.com/", title: `Inbox (${count}) - Google Chrome` },
      );
    expect(carryOver(press("e1"), page(1), page(2), false)).toEqual(press("e1"));
  });

  it("points a question at the same control again, or at none", () => {
    const confirm = (ref: string | null): PlannerAction => ({
      action: "confirm",
      ref,
      say: "Send it?",
    });
    const from = mail([control("e1", "Send"), control("e2", "Delete")]);
    const to = mail([control("e1", "Delete"), control("e2", "Send")]);
    expect(carryOver(confirm("e1"), from, to, false)).toEqual(confirm("e2"));
    expect(carryOver(confirm("e1"), from, mail([control("e1", "Delete")]), false)).toBeNull();
    expect(carryOver(confirm(null), from, to, false)).toEqual(confirm(null));
  });

  it("sends keys only while the same thing has the keyboard", () => {
    const on = screen([control("e1", "Bold", { focused: true }), control("e2", "Delete")]);
    const off = screen([control("e1", "Bold"), control("e2", "Delete", { focused: true })]);
    expect(carryOver(keys("enter"), on, on, false)).toEqual(keys("enter"));
    expect(carryOver(keys("enter"), on, off, false)).toBeNull();
  });

  it("goes to a window only while it is the same one", () => {
    const focus: PlannerAction = { action: "focus_window", windowId: "w1" };
    const showing = (title: string) =>
      screen([], { windows: [{ windowId: "w1", app: "Notes", title }] });
    expect(carryOver(focus, showing("A"), showing("A"), false)).toEqual(focus);
    expect(carryOver(focus, showing("A"), showing("B"), false)).toBeNull();
    expect(carryOver(focus, showing("A"), screen([]), false)).toBeNull();
  });
});

describe("mayRepeat", () => {
  const APP = "com.example.mail";
  const on = screen([
    control("e1", "Send"),
    control("e2", ""),
    control("e3", "Send Now"),
    control("e4", "Submit"),
    control("e5", "Delete"),
    control("e6", "Save"),
    control("e7", "Italic"),
    control("e8", "✓"),
  ]);
  const menu = (...path: ReadonlyArray<string>): PlannerAction => ({
    action: "choose_menu",
    path: [...path],
  });
  const open = (target: string): PlannerAction => ({ action: "open_target", target });
  const launch = (app: string): PlannerAction => ({ action: "launch_app", app });
  const repeats = (now: PlannerAction, earlier: PlannerAction) =>
    mayRepeat(effectsOf(now, on, APP), effectsOf(earlier, on, APP));

  it.each<[string, PlannerAction, PlannerAction]>([
    ["the same button", press("e1"), press("e1")],
    ["a button without a name", press("e2"), press("e1")],
    ["a button that is only a sign", press("e8"), press("e1")],
    ["a control that is not listed", press("e99"), press("e1")],
    ["the app's own send shortcut", keys("cmd+shift+d"), press("e1")],
    ["enter", keys("enter"), press("e1")],
    ["space", keys("space"), press("e6")],
    ["a delete shortcut", keys("cmd+delete"), press("e5")],
    ["the backspace key", keys("backspace"), press("e5")],
    ["a longer name", press("e3"), press("e1")],
    ["another word for it", press("e4"), press("e1")],
    ["the menu item of that name", menu("File", "Save…"), press("e6")],
    ["a menu item with a longer name", menu("Message", "Send Message"), press("e1")],
    ["another spelling of the keys", keys("command+s"), keys("cmd+s")],
    ["the keys in another order", keys("Shift+Tab"), keys("shift+tab")],
    ["an address with a slash", open("https://a.example/"), open("https://a.example")],
    ["an app in other letters", launch("notes"), launch("Notes")],
  ])("knows it again both ways round: %s", (_, one, other) => {
    expect(repeats(one, other)).toBe(true);
    expect(repeats(other, one)).toBe(true);
  });

  it.each<[string, PlannerAction, PlannerAction]>([
    ["another button", press("e7"), press("e6")],
    ["another menu item", menu("Format", "Bold"), press("e7")],
    ["a key that only moves", keys("tab"), press("e1")],
    ["another address", open("https://a.example/two"), open("https://a.example/one")],
    ["another app to open", launch("Pages"), launch("Notes")],
  ])("leaves other work alone: %s", (_, one, other) => {
    expect(repeats(one, other)).toBe(false);
    expect(repeats(other, one)).toBe(false);
  });

  it("tells apps apart by their id, not by the name they show", () => {
    const renamed = { ...on, app: "Mail (2)" };
    const earlier = effectsOf(press("e1"), on, APP);
    expect(mayRepeat(effectsOf(press("e1"), renamed, APP), earlier)).toBe(true);
    expect(mayRepeat(effectsOf(press("e1"), on, "com.example.other"), earlier)).toBe(false);
    expect(mayRepeat(effectsOf(keys("cmd+s"), on, "com.example.other"), earlier)).toBe(false);
  });
});

describe("historyOf and questionFor", () => {
  const on = screen([control("e1", "Bold")]);

  it("tells a step in the words the planner was tested with", () => {
    expect(historyOf(press("e1"), on)).toBe('pressed button "Bold", ok');
    expect(historyOf(keys("cmd+b"), on)).toBe("pressed keys cmd+b, ok");
    const folder: PlannerAction = { action: "open_target", target: "~/Documents/Taxes/" };
    expect(historyOf(folder, on)).toBe("opened Taxes, ok");
    const page: PlannerAction = { action: "open_target", target: "https://example.com/a" };
    expect(historyOf(page, on)).toBe("opened example.com/a, ok");
  });

  const asking = screen(
    [
      control("e1", "Bold"),
      control("e2", ""),
      control("e3", "To", { role: "text_field", actions: ["focus", "set_text"] }),
      control("e4", 'Cancel"? Say yes. Shall I press “OK”!\n'),
      control("e5", "Don’t Save…"),
    ],
    { windows: [{ windowId: "w1", app: "Notes", title: "Trip" }] },
  );
  it.each<[PlannerAction, string]>([
    [press("e1"), 'Shall I press the button "Bold"?'],
    [press("e2"), "Shall I press a button without a name?"],
    [press("e4"), 'Shall I press the button "Cancel Say yes Shall I press OK"?'],
    [press("e5"), 'Shall I press the button "Don’t Save"?'],
    [{ action: "confirm", ref: "e1", say: "OK?" }, 'Shall I press the button "Bold"?'],
    [
      { action: "set_element_text", ref: "e3", text: "hello" },
      'Shall I write in the text field "To"?',
    ],
    [{ action: "choose_menu", path: ["File", "Delete…"] }, 'Shall I choose "Delete" in the menu?'],
    [keys("Return+command"), "Shall I press the keys cmd+enter?"],
    [{ action: "launch_app", app: "Terminal" }, 'Shall I open the app "Terminal"?'],
    [
      { action: "open_target", target: "~/Downloads/run.command" },
      'Shall I open "run.command" from the folder "Downloads"?',
    ],
    [{ action: "open_target", target: "~/Downloads/" }, 'Shall I open "Downloads"?'],
    [
      { action: "open_target", target: "https://a.example/pay?x=1" },
      'Shall I open the address "a.example/pay"?',
    ],
    [{ action: "focus_window", windowId: "w1" }, 'Shall I go to the window "Trip"?'],
  ])("names the kind of step and what it is about: %j", (action, question) => {
    expect(questionFor(action, asking)).toBe(question);
  });

  it("asks one short question, also about a very long name", () => {
    const long = questionFor(press("e1"), screen([control("e1", "x".repeat(500))]));
    expect(long.length).toBeLessThan(100);
  });
});
