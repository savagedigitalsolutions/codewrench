import { describe, expect, it } from "@effect/vitest";

import {
  checkPlannerAction,
  type PlannerAction,
  type PlannerElement,
} from "./ComputerPlannerActions.ts";
import type { TokenChance } from "./ComputerPlannerChances.ts";
import type { PlannerInput } from "./ComputerPlannerPrompt.ts";
import {
  certaintyOf,
  decideStep,
  decideStepOnOne,
  type QuickAnswer,
  secondLook,
} from "./ComputerPlannerSecondLook.ts";

const element = (
  ref: string,
  role: string,
  name: string,
  extra: Partial<PlannerElement> = {},
): PlannerElement => ({
  ref,
  role,
  name,
  bounds: { x: 0, y: 0, width: 10, height: 10 },
  enabled: true,
  focused: false,
  actions: role === "text_field" ? ["focus", "set_text"] : ["press"],
  ...extra,
});
const input = (
  request: string,
  elements: ReadonlyArray<PlannerElement>,
  said: ReadonlyArray<string> = [],
): PlannerInput => ({
  request,
  history: said.map((text) => ({ who: "owner", text })),
  screen: { os: "macos", app: "Notes", title: "Notes", elements, truncated: false, windows: [] },
});
const press = (ref: string): PlannerAction => ({ action: "press_element", ref });
const type = (ref: string, text: string): PlannerAction => ({
  action: "set_element_text",
  ref,
  text,
});

/** What fills a list of alternatives up to the four a server sends. */
const RARE = ["set", "open", "choose", "focus"];
/** Tokens the way the model writes them, each at a chance, with the others that were likely. */
const tokens = (
  ...parts: ReadonlyArray<readonly [token: string, chance: number, others?: Record<string, number>]>
): ReadonlyArray<Required<TokenChance>> =>
  parts.map(([token, chance, others = {}]) => ({
    token,
    logprob: Math.log(chance),
    top_logprobs: Object.entries({
      ...Object.fromEntries(RARE.map((rare) => [rare, 1e-9])),
      [token]: chance,
      ...others,
    })
      .filter(([, its]) => its > 0)
      .map(([other, its]) => ({ token: other, logprob: Math.log(its) })),
  }));
const pressing = (ref: string, sure: number, asking = 0) =>
  tokens(
    ['{"', 1],
    ["action", 1],
    ['":"', 1],
    ["press", 1 - asking, { ask: asking }],
    ["_element", 1],
    ['","', 1],
    ["ref", 1],
    ['":"', 1],
    ["e", 1],
    [ref.slice(1), sure],
    ['"}', 1],
  );
/** The same answer, begun with this much chance for its first token. */
const begun = (chance: number, chances: ReadonlyArray<Required<TokenChance>>) => [
  ...tokens(['{"', chance, { The: 1 - chance }]),
  ...chances.slice(1),
];
const answer = (action: PlannerAction | null, chances = pressing("e1", 1)): QuickAnswer => ({
  action,
  chances,
});

describe("certaintyOf", () => {
  it("reads the chance of asking and the chance of the control", () => {
    const { doubt, control } = certaintyOf(pressing("e12", 0.7, 0.2));
    expect(doubt).toBeCloseTo(0.2);
    expect(control).toBeCloseTo(0.7);
  });

  it("adds up every way of not acting, and leaves the text of an answer out", () => {
    const written = tokens(
      ['{"action":"', 1],
      ["set", 0.8, { ask: 0.06, confirm: 0.05, done: 0.04, list: 0.03, open: 0.02 }],
      ['_element_text","ref":"', 1],
      ['e4"', 0.9],
      [',"text":"', 1],
      ["milk", 0.1, { ask: 0.9 }],
      ['"}', 1],
    );
    const { doubt, control } = certaintyOf(written);
    expect(doubt).toBeCloseTo(0.18);
    expect(control).toBeCloseTo(0.9);
  });

  it("takes missing or unreadable chances for doubt, never for certainty", () => {
    expect(certaintyOf([]).doubt).toBe(1);
    const bare = pressing("e1", 1).map(({ token, logprob }) => ({ token, logprob }));
    expect(certaintyOf(bare).doubt).toBe(1);
    // Another way of cutting the text, so the place of the action or the control is never found.
    expect(certaintyOf(tokens(['{"action":', 1], ['"press_element', 1])).doubt).toBe(1);
    const joined = tokens(['{"action":"', 1], ["press", 1], ['_element","ref', 1], ['":"e1"}', 1]);
    expect(certaintyOf(joined)).toMatchObject({ doubt: 0, control: 0 });
  });

  it("takes a chance the server sent as null, or above one, for doubt", () => {
    // JSON has no minus infinity and no NaN, so a server that means either one sends null.
    for (const logprob of [null, Number.NaN, 0.5, -Infinity]) {
      const broken = pressing("e1", 1).map((one) =>
        one.token === "1" ? { ...one, logprob } : one,
      );
      expect(certaintyOf(broken)).toEqual({ doubt: 1, control: 0 });
      const beside = pressing("e1", 1, 0.01).map((one) => ({
        ...one,
        top_logprobs: one.top_logprobs.map((other) =>
          other.token === "ask" ? { ...other, logprob } : other,
        ),
      }));
      expect(certaintyOf(beside).doubt).toBe(1);
    }
  });

  it("takes fewer alternatives than it asked for as doubt", () => {
    const short = pressing("e1", 1).map((one) => ({
      ...one,
      top_logprobs: one.top_logprobs.slice(-3),
    }));
    expect(certaintyOf(short).doubt).toBe(1);
  });

  it("knows a word that holds back with a space around it", () => {
    const written = tokens(
      ['{"action":"', 1],
      ["press", 0.6, { " ask": 0.2, "\tdone": 0.1, " a": 0.05 }],
      ['_element"}', 1],
    );
    expect(certaintyOf(written).doubt).toBeCloseTo(0.3);
  });

  it("knows a piece of a word that holds back, but not another action's first letter", () => {
    const first = (others: Record<string, number>) =>
      certaintyOf(tokens(['{"action":"', 1], ["press", 0.6, others], ['_element"}', 1])).doubt;
    expect(first({ con: 0.3 })).toBeCloseTo(0.3);
    expect(first({ confirm: 0.2, as: 0.1 })).toBeCloseTo(0.3);
    expect(first({ l: 0.3, launch: 0.1 })).toBe(0);
  });
});

describe("secondLook", () => {
  const question = (action: PlannerAction, given: PlannerInput) => {
    const asked = secondLook(action, given);
    return asked?.action === "ask" ? asked.say : asked;
  };

  it("never types into a password field", () => {
    const fields = [element("e1", "text_field", "Password", { secure: true })];
    expect(question(type("e1", "hunter2"), input("My password is hunter2", fields))).toMatch(
      /type it yourself/u,
    );
    expect(secondLook(press("e1"), input("Click the password field", fields))).toBeNull();
  });

  it("asks when the field says that already", () => {
    const fields = [
      element("e1", "text_field", "City", { value: "Lisbon" }),
      element("e2", "text_field", "Street"),
    ];
    const look = (ref: string, text: string) =>
      secondLook(type(ref, text), input("set the city to Lisbon and save", fields));
    expect(look("e1", "Lisbon")).toMatchObject({ action: "ask" });
    // Another spelling is a change, and a field that shows no text may have some.
    expect(look("e1", "LISBON")).toBeNull();
    expect(look("e2", "")).toBeNull();
  });

  it("says so when a control is off or selected already", () => {
    const off = [element("e1", "button", "Publish", { enabled: false })];
    expect(question(press("e1"), input("Publish it", off))).toBe(
      '"Publish" is switched off right now. What should I do?',
    );
    const folds = { selected: true, expanded: false, actions: ["select", "expand"] as const };
    const rows = [element("e1", "row", "Photos", folds)];
    expect(question(press("e1"), input("Go to photos", rows))).toMatch(/selected already/u);
    const other = [element("e1", "tab", "Photos", { selected: false })];
    expect(secondLook(press("e1"), input("Go to photos", other))).toBeNull();
  });

  it("leaves everything else alone", () => {
    const list = [element("e1", "button", "Save")];
    expect(secondLook({ action: "press_keys", keys: "cmd+s" }, input("Save", list))).toBeNull();
    expect(secondLook(press("e9"), input("Save", list))).toBeNull();
    expect(secondLook(press("e1"), input("Save", list))).toBeNull();
  });
});

describe("a second control that fits", () => {
  /** What the referee gets to choose from, or null when a sure press needs none. */
  const choices = (ref: string, given: PlannerInput) => {
    const sure = answer(press(ref), pressing(ref, 1));
    const decision = decideStep(sure, sure, given, "not_asked");
    return !decision.agreed && decision.reason === "needs_referee" ? decision.candidates : null;
  };
  const both = [press("e1"), press("e2")];

  it("is put beside the chosen one when both fit the same words", () => {
    const people = [element("e1", "link", "Sam Reyes"), element("e2", "link", "Sam Okafor")];
    expect(choices("e1", input("Open Sam", people))).toEqual(both);
  });

  it("is none when the owner made the choice", () => {
    const people = [element("e1", "link", "Sam Reyes"), element("e2", "link", "Sam Okafor")];
    expect(choices("e1", input("Open Sam Reyes", people))).toBeNull();
    expect(choices("e1", input("Open the first Sam", people))).toBeNull();
    expect(choices("e1", input("Open Sam", people, ["Find Reyes"]))).toBeNull();
  });

  it("is none when the other one is no real choice", () => {
    const chosen = element("e1", "link", "Sam Reyes");
    const beside = (other: PlannerElement) => choices("e1", input("Open Sam", [chosen, other]));
    expect(beside(element("e2", "button", "Sam Okafor"))).toBeNull();
    expect(beside(element("e2", "link", "Sam Okafor", { enabled: false }))).toBeNull();
    expect(beside(element("e2", "link", "Sam Reyes"))).toBeNull();
    expect(beside(element("e2", "link", "Lee Okafor"))).toBeNull();
    // The whole name was said, and a file's ending does not have to be.
    const files = [element("e1", "row", "Budget.xlsx"), element("e2", "row", "Budget Old.xlsx")];
    expect(choices("e1", input("Open budget", files))).toBeNull();
  });

  const between = (request: string, role: string, chosen: string, other: string) =>
    choices("e1", input(request, [element("e1", role, chosen), element("e2", role, other)]));

  it("reads a number, a date and a version the way people say them", () => {
    expect(between("Open receipt 61", "row", "Receipt 061", "Receipt 001")).toBeNull();
    expect(between("Pick Thursday the 12th", "button", "Thu 12 Mar", "Thu 19 Mar")).toBeNull();
    expect(between("Open version two", "link", "Version 2 notes", "Version 3 notes")).toBeNull();
    expect(between("Open plan v2", "row", "Plan v2 draft", "Plan v3 draft")).toBeNull();
    // Nothing said tells these two apart.
    expect(between("Pick Thursday", "button", "Thu 12 Mar", "Thu 19 Mar")).toEqual(both);
  });

  it("is none when a name only mentions the word", () => {
    const long = "How we moved every photo out of the old album in one evening";
    expect(between("Open the album", "link", "Album art", long)).toBeNull();
    expect(between("Open the cart", "button", "Cart empty", "Add to cart")).toBeNull();
    expect(between("Open Lee's page", "link", "Lee Park", "Lees Crossing")).toEqual(both);
  });

  it("counts when the request only holds a word like guest or request", () => {
    expect(between("Open the guest list", "row", "Guest list May", "Guest list June")).toEqual(
      both,
    );
    expect(between("Open the biggest list", "row", "List May", "List June")).toBeNull();
  });

  it("is found by several words wherever they stand in the name", () => {
    expect(between("Open Blue Harbor", "row", "Blue Harbor sort", "Sheets Blue Harbor")).toEqual(
      both,
    );
  });

  it("asks which row when the controls share a name and the words fit two rows", () => {
    const at = (x: number, y: number) => ({ bounds: { x, y, width: 80, height: 20 } });
    const drives = (request: string) =>
      input(request, [
        element("e3", "row", "Pelican Red", at(0, 0)),
        element("e1", "button", "Eject", at(100, 0)),
        element("e4", "row", "Pelican Blue", at(0, 30)),
        element("e2", "button", "Eject", at(100, 30)),
      ]);
    const which = {
      action: "ask",
      say: 'Do you mean the one at "Pelican Red" or the one at "Pelican Blue"?',
    };
    expect(secondLook(press("e1"), drives("Eject the pelican drive"))).toEqual(which);
    expect(secondLook(press("e1"), drives("Eject Pelican Red"))).toBeNull();
  });

  describe("in a list with the same button on every line", () => {
    const lines = (extra: Partial<PlannerElement> = {}, role = "button", name = "Delete") =>
      ["Flutter By", "The Way Home", "Paper Moon"].flatMap((title, at) => [
        element(`e${at + 10}`, "text", title, {
          bounds: { x: 0, y: at * 30, width: 100, height: 20 },
        }),
        element(`e${at + 1}`, role, name, {
          bounds: { x: 120, y: at * 30, width: 60, height: 20 },
          ...extra,
        }),
      ]);
    const which = {
      action: "ask",
      say: 'Do you mean the one at "The Way Home" or the one at "Flutter By"?',
    };
    const confirm = (ref: string | null): PlannerAction => ({
      action: "confirm",
      ref,
      say: "Delete it?",
    });

    it("asks which row before it asks for a yes to the wrong one", () => {
      const screen = input("delete flutter by", lines());
      const one = (action: PlannerAction) => decideStepOnOne(answer(action), "not_in", screen);
      expect(one(confirm("e2"))).toEqual({ agreed: true, action: which, held: confirm("e2") });
      expect(one(confirm("e1"))).toEqual({ agreed: true, action: confirm("e1") });
      expect(one(confirm(null))).toEqual({ agreed: true, action: confirm(null) });
      // Also when only one of two answers wanted a yes first.
      const [first, second] = [answer(confirm("e2")), answer(press("e2"))];
      expect(decideStep(first, second, screen, "not_asked")).toEqual({
        agreed: true,
        action: which,
        held: confirm("e2"),
      });
    });

    it("asks which row when a yes would press the wrong one", () => {
      const screen = input("yes", lines(), ["delete flutter by"]);
      expect(secondLook(press("e2"), screen)).toEqual(which);
      expect(secondLook(press("e1"), screen)).toBeNull();
    });

    it("does not ask before it only scrolls there or has nothing left to do", () => {
      const scroll: PlannerAction = {
        action: "press_element",
        ref: "e2",
        how: "scroll_into_view",
      };
      const far = lines({ actions: ["press", "scroll_into_view"] });
      expect(secondLook(press("e2"), input("show flutter by", far))).toEqual(which);
      expect(secondLook(scroll, input("show flutter by", far))).toBeNull();
      const on = lines({ checked: true, actions: ["press"] }, "radio", "");
      expect(secondLook(press("e2"), input("pick flutter by", on))).toEqual({ action: "done" });
    });
  });

  it("counts when it has everything the owner said and more", () => {
    const times = [
      element("e1", "row", "Capture 13.04.43"),
      element("e2", "row", "Capture 15.04.31"),
      element("e3", "row", "Capture 11.20.09"),
    ];
    expect(choices("e1", input("Open the one from 15:04", times))).toEqual(both);
    expect(choices("e2", input("Open the one from 15:04", times))).toBeNull();
    // Several that have more say nothing about one of them.
    const more = [...times, element("e4", "row", "Capture 15.04.58")];
    expect(choices("e1", input("Open the one from 15:04", more))).toBeNull();
  });
});

describe("a control that shows it is on or open", () => {
  const decide = (request: string, one: PlannerElement) => {
    const sure = answer(press("e1"));
    return decideStep(sure, sure, input(request, [one]), "not_asked");
  };
  const orDone = { reason: "needs_referee", candidates: [press("e1"), { action: "done" }] };
  const goes = { agreed: true, action: press("e1") };

  it("may be done already", () => {
    expect(decide("Follow them", element("e1", "button", "Following"))).toMatchObject(orDone);
    const checked = element("e1", "checkbox", "Grid", { checked: true });
    expect(decide("Turn on the grid", checked)).toMatchObject(orDone);
    const open = element("e1", "row", "Trips", { expanded: true });
    expect(decide("Open trips", open)).toMatchObject(orDone);
    const triangle = element("e1", "disclosure_triangle", "", { value: "1" });
    expect(decide("Open that part", triangle)).toMatchObject(orDone);
  });

  it("is pressed when the owner wants it off, or when it is off", () => {
    for (const request of ["Unfollow them", "Stop following them", "Turn that off"]) {
      expect(decide(request, element("e1", "button", "Following"))).toEqual(goes);
    }
    expect(decide("Follow them", element("e1", "button", "Follow"))).toEqual(goes);
    expect(decide("Save it", element("e1", "button", "Save"))).toEqual(goes);
    const off = element("e1", "checkbox", "Grid", { checked: false });
    expect(decide("Turn on the grid", off)).toEqual(goes);
  });
});

describe("decideStep", () => {
  const save = input("Save", [
    element("e1", "button", "Save"),
    element("e2", "button", "Close", { enabled: false }),
  ]);

  it("acts when both answers agree and are sure", () => {
    expect(decideStep(answer(press("e1")), answer(press("e1")), save, "not_asked")).toEqual({
      agreed: true,
      action: press("e1"),
    });
  });

  it("puts a program's name right before it compares, and still trusts the answer's chances", () => {
    const launching = (
      app: string,
      chances = tokens(
        ['{"', 1],
        ["action", 1],
        ['":"', 1],
        ["launch_app", 1],
        ['","', 1],
        ["app", 1],
        ['":"', 1],
        [app, 1],
        ['"}', 1],
      ),
    ) => answer({ action: "launch_app", app }, chances);
    const given = { ...input("get chrome up", []), facts: { installed: ["Google Chrome"] } };
    const chrome = { action: "launch_app", app: "Google Chrome" };
    const decide = (one: QuickAnswer, other: QuickAnswer, asked: PlannerInput = given) =>
      decideStep(one, other, asked, "not_asked");
    expect(decide(launching("Chrome"), launching("Chrome"))).toEqual({
      agreed: true,
      action: chrome,
    });
    expect(decide(launching("Chrome"), launching("Google Chrome"))).toEqual({
      agreed: true,
      action: chrome,
    });
    // Chances of another answer still say nothing about this one.
    const foreign = launching("Chrome", pressing("e1", 1));
    expect(decide(foreign, foreign).agreed).toBe(false);
    const missing = decide(launching("Paint"), launching("Paint"));
    expect(missing).toMatchObject({ agreed: true, action: { action: "ask" } });
  });

  it("asks when they differ or one is missing", () => {
    const other = answer(press("e2"), pressing("e2", 1));
    expect(decideStep(answer(press("e1")), other, save, "no_answer")).toEqual({
      agreed: false,
      reason: "different",
    });
    expect(decideStep(answer(press("e1")), answer(null), save, "not_asked")).toEqual({
      agreed: false,
      reason: "no_answer",
    });
  });

  it("asks when either one nearly asked, or was not sure of the control", () => {
    const unsure = { agreed: false, reason: "unsure", held: press("e1") };
    const sure = answer(press("e1"));
    const nearlyAsked = answer(press("e1"), pressing("e1", 1, 0.2));
    const guessed = answer(press("e1"), pressing("e1", 0.8));
    expect(decideStep(sure, nearlyAsked, save, "no_answer")).toEqual(unsure);
    expect(decideStep(nearlyAsked, sure, save, "no_answer")).toEqual(unsure);
    expect(decideStep(sure, guessed, save, "no_answer")).toEqual(unsure);
    // A trace of doubt is in most answers and is no reason to stop.
    const fine = answer(press("e1"), pressing("e1", 0.9, 0.05));
    expect(decideStep(fine, fine, save, "not_asked").agreed).toBe(true);
  });

  it("puts the question of the second look before an unsure answer", () => {
    const pressed = answer(press("e2"), pressing("e2", 0.5));
    const decided = decideStep(pressed, pressed, save, "not_asked");
    expect(decided.agreed && decided.action.action).toBe("ask");
    expect(decided.held).toEqual(press("e2"));
  });

  it("asks when the chances did not come along or are no numbers", () => {
    const silent = answer(press("e1"), []);
    expect(decideStep(silent, silent, save, "not_asked")).toMatchObject({
      agreed: false,
      reason: "unsure",
    });
    const broken = answer(press("e1"), pressing("e1", Number.NaN));
    expect(decideStep(broken, broken, save, "not_asked")).toMatchObject({
      agreed: false,
      reason: "unsure",
    });
  });

  it("asks when the chances belong to another answer or stop halfway", () => {
    const unsure = { agreed: false, reason: "unsure", held: press("e1") };
    const sure = answer(press("e1"));
    const halfway = answer(press("e1"), pressing("e1", 1).slice(0, 5));
    const another = answer(press("e1"), pressing("e2", 1));
    expect(decideStep(sure, halfway, save, "not_asked")).toEqual(unsure);
    expect(decideStep(another, sure, save, "not_asked")).toEqual(unsure);
    const keys: PlannerAction = { action: "press_keys", keys: "cmd+s" };
    const written = tokens(['{"action":"', 1], ["press", 1], ['_keys","keys":"cmd+s"}', 1]);
    expect(decideStep(answer(keys, written), answer(keys, written), save, "not_asked").agreed).toBe(
      true,
    );
    const cutOff = answer(keys, written.slice(0, 2));
    expect(decideStep(answer(keys, written), cutOff, save, "not_asked")).toMatchObject({
      reason: "unsure",
    });
  });

  describe("a press on something that is chosen already", () => {
    const decide = (
      only: PlannerElement,
      action = press("e1"),
      chances = pressing("e1", 1),
      others: ReadonlyArray<PlannerElement> = [],
      request = "Go on",
    ) => {
      const one = answer(action, chances);
      return decideStep(one, one, input(request, [only, ...others]), "not_asked");
    };
    const done = { agreed: true, action: { action: "done" }, held: press("e1") };
    const row = { actions: ["select", "show_menu"], selected: true } as const;

    it("is done already for a radio button, a tab and a row that a press only selects", () => {
      expect(decide(element("e1", "radio", "Light", { checked: true }))).toEqual(done);
      expect(decide(element("e1", "radio", "Light", { selected: true }))).toEqual(done);
      expect(decide(element("e1", "tab", "Photos", { selected: true }))).toEqual(done);
      expect(decide(element("e1", "row", "Lisbon", row))).toEqual(done);
    });

    it("goes ahead when the state is missing, unclear or off", () => {
      for (const extra of [{}, { checked: false }, { checked: true, selected: false }]) {
        const decided = decide(element("e1", "radio", "Light", extra));
        expect(decided).toEqual({ agreed: true, action: press("e1") });
      }
      const unknown = element("e1", "row", "Lisbon", { actions: ["select"] });
      expect(decide(unknown)).toEqual({ agreed: true, action: press("e1") });
    });

    it("never holds for a control that a press switches, opens or runs", () => {
      for (const role of ["checkbox", "switch", "button", "link"]) {
        const decided = decide(element("e1", role, "Light", { selected: true }));
        expect(decided).toEqual({ agreed: true, action: press("e1") });
      }
      // A press opens this one, whatever else it does.
      const opens = element("e1", "row", "Lisbon", { ...row, actions: ["press", "select"] });
      expect(decide(opens)).toEqual({ agreed: true, action: press("e1") });
      for (const expanded of [true, false]) {
        const folds = decide(element("e1", "row", "Trips", { ...row, expanded }));
        expect(folds.agreed && folds.action.action).toBe("ask");
      }
    });

    it("holds for a plain press only", () => {
      const how: PlannerAction = { action: "press_element", ref: "e1", how: "show_menu" };
      const written = tokens(
        ['{"action":"', 1],
        ["press", 1],
        ['_element","ref":"', 1],
        ['e1"', 1],
        [',"how":"show_menu"}', 1],
      );
      const decided = decide(element("e1", "row", "Lisbon", row), how, written);
      expect(decided).toEqual({ agreed: true, action: how });
    });

    it("goes to the referee when the answers were unsure or another one fits the words", () => {
      const light = element("e1", "radio", "Light", { checked: true });
      expect(decide(light, press("e1"), pressing("e1", 0.6))).toMatchObject({
        reason: "needs_referee",
      });
      const sam = element("e1", "row", "Sam Reyes", row);
      const other = element("e2", "row", "Sam Okafor", { actions: ["select"] });
      const asked = decide(sam, press("e1"), pressing("e1", 1), [other], "Show Sam");
      expect(asked).toMatchObject({ candidates: [press("e1"), press("e2")] });
    });
  });

  describe("the referee", () => {
    const two = input("Go on", [element("e1", "button", "Save"), element("e2", "button", "Close")]);
    const sure = answer(press("e1"));
    const other = answer(press("e2"), pressing("e2", 1));
    const close = answer(press("e1"), pressing("e1", 0.6));
    const slow = answer(press("e1"), begun(0.3, pressing("e1", 1)));
    const done: PlannerAction = { action: "done" };
    const asks: PlannerAction = { action: "ask", say: "Which one?" };
    const picks = (pick: PlannerAction | "ask" | "none", chance = 1) => ({ pick, chance });

    it("is asked when the answers differ, were close, or began against the model's will", () => {
      expect(decideStep(sure, other, two, "not_asked")).toEqual({
        agreed: false,
        reason: "needs_referee",
        candidates: [press("e1"), press("e2")],
      });
      for (const pair of [close, slow]) {
        expect(decideStep(pair, sure, two, "not_asked")).toEqual({
          agreed: false,
          reason: "needs_referee",
          candidates: [press("e1")],
          held: press("e1"),
        });
      }
      const even = answer(press("e1"), begun(0.5, pressing("e1", 1)));
      expect(decideStep(even, even, two, "not_asked").agreed).toBe(true);
    });

    it("decides by a clear choice", () => {
      expect(decideStep(sure, other, two, picks(press("e2")))).toEqual({
        agreed: true,
        action: press("e2"),
      });
      expect(decideStep(close, close, two, picks(press("e1"), 0.9))).toEqual({
        agreed: true,
        action: press("e1"),
      });
      const isDone = answer(done, tokens(['{"action":"', 1], ["done", 1], ['"}', 1]));
      expect(decideStep(sure, isDone, two, picks(done))).toMatchObject({ action: done });
    });

    it("leaves it to the owner when it is not clear, finds none right or is silent", () => {
      const settled = [
        picks(press("e1"), 0.79),
        picks("ask", 0.79),
        picks("none"),
        "no_answer",
      ] as const;
      for (const referee of settled) {
        expect(decideStep(sure, other, two, referee)).toEqual({
          agreed: false,
          reason: "different",
        });
        expect(decideStep(close, close, two, referee)).toEqual({
          agreed: false,
          reason: "unsure",
          held: press("e1"),
        });
      }
    });

    it("asks which one is meant when that is its clear choice", () => {
      expect(decideStep(sure, other, two, picks("ask", 0.8))).toEqual({
        agreed: true,
        action: { action: "ask", say: 'Do you mean "Save" or "Close"?' },
      });
      // Only one name to offer, and the pair that agreed on it stays known.
      expect(decideStep(close, close, two, picks("ask"))).toEqual({
        agreed: true,
        action: { action: "ask", say: "Which one do you mean?" },
        held: press("e1"),
      });
      const asking = answer(
        asks,
        tokens(['{"action":"', 1], ["ask", 1], ['","say":"Which one?"}', 1]),
      );
      expect(decideStep(sure, asking, two, picks("ask"))).toEqual({ agreed: true, action: asks });
    });

    it("cannot outvote an answer that held back from a risky control", () => {
      const risky = input("Go on", [element("e1", "button", "Delete")]);
      const keys = answer({ action: "press_keys", keys: "cmd+backspace" }, [
        ...tokens(['{"action":"', 1], ["press", 1], ['_keys","keys":"cmd+backspace"}', 1]),
      ]);
      const holds = [asks, done];
      for (const action of holds) {
        const written = tokens(['{"action":"', 1], [JSON.stringify(action).slice(11), 1]);
        const held = answer(action, written);
        for (const wants of [sure, keys]) {
          for (const referee of ["not_asked", picks(wants.action!)] as const) {
            expect(decideStep(wants, held, risky, referee).agreed).toBe(false);
            expect(decideStep(held, wants, risky, referee)).not.toMatchObject({
              reason: "needs_referee",
            });
          }
        }
      }
    });

    /** An answer that was sure of itself, for an action that names no control by its ref. */
    const wants = (action: PlannerAction) => {
      const [, start = "", word = "", rest = ""] =
        /^(\{"action":")([a-z]+)(.*)$/u.exec(JSON.stringify(action)) ?? [];
      return answer(action, tokens([start, 1], [word, 1], [rest, 1]));
    };

    it("never turns a wish for a yes from the owner into an action", () => {
      const harmless = ["Continue", "Complete", "OK", "Book", "Renew", "Tip $5"];
      for (const name of harmless) {
        const screen = input("Go on", [
          element("e1", "button", name),
          element("e2", "button", "Close"),
        ]);
        const confirm: PlannerAction = { action: "confirm", ref: "e1", say: "Sure?" };
        const loose: PlannerAction = { action: "confirm", ref: null, say: "Sure?" };
        const both = (one: QuickAnswer, two: QuickAnswer, referee: PlannerAction) =>
          [
            decideStep(one, two, screen, "not_asked"),
            decideStep(two, one, screen, picks(referee)),
          ] as const;
        // The same control, no control, or nothing that names one: the owner gets that question.
        const others = [
          press("e1"),
          asks,
          done,
          { action: "press_keys", keys: "cmd+s" },
          { action: "choose_menu", path: ["File", "Save"] },
        ] as const;
        for (const other of others) {
          const answered = other === others[0] ? sure : wants(other);
          for (const decided of both(wants(confirm), answered, other)) {
            expect(decided).toEqual({ agreed: true, action: confirm });
          }
        }
        for (const decided of both(wants(loose), sure, press("e1"))) {
          expect(decided).toEqual({ agreed: true, action: loose });
        }
        for (const decided of both(wants(loose), wants(confirm), confirm)) {
          expect(decided).toEqual({ agreed: true, action: confirm });
        }
        // Another control: the owner says which.
        for (const decided of both(wants(confirm), other, press("e2"))) {
          expect(decided).toMatchObject({
            agreed: true,
            action: { action: "ask", say: expect.stringContaining(`"${name}"`) },
          });
        }
      }
    });

    it("may settle a one-sided question about unclear words", () => {
      const screen = input("Go on", [element("e1", "button", "Continue")]);
      expect(decideStep(sure, wants(asks), screen, picks(press("e1")))).toEqual({
        agreed: true,
        action: press("e1"),
      });
    });

    it("cannot choose an action it was not offered", () => {
      const elsewhere: ReadonlyArray<PlannerAction> = [
        press("e3"),
        type("e1", "Hi"),
        { action: "press_element", ref: "e1", how: "select" },
      ];
      for (const pick of elsewhere) {
        expect(decideStep(sure, other, two, picks(pick))).toEqual({
          agreed: false,
          reason: "different",
        });
        expect(decideStep(close, close, two, picks(pick))).toMatchObject({ agreed: false });
      }
    });

    it("never presses a look-alike that neither answer named", () => {
      const row: Partial<PlannerElement> = { actions: ["select"] };
      const sams = input("Show Sam", [
        element("e1", "row", "Sam Reyes", row),
        element("e2", "row", "Sam Okafor", row),
      ]);
      const question = { action: "ask", say: 'Do you mean "Sam Reyes" or "Sam Okafor"?' };
      expect(decideStep(sure, sure, sams, picks(press("e2")))).toEqual({
        agreed: true,
        action: question,
        held: press("e1"),
      });
      expect(decideStep(sure, wants(asks), sams, picks(press("e2")))).toEqual({
        agreed: true,
        action: question,
      });
      // One that an answer did name is still the referee's to choose.
      expect(decideStep(sure, sure, sams, picks(press("e1")))).toMatchObject({
        action: press("e1"),
      });
      expect(decideStep(sure, other, sams, picks(press("e2")))).toMatchObject({
        action: press("e2"),
      });
    });

    describe("a control the owner named and both answers passed by", () => {
      const named = element("e2", "row", "Hanna Woźniak", { actions: ["select"] });
      const people = input("hannah wozniak please", [element("e1", "link", "Contacts"), named]);
      const typed = type("e1", "Hannah Wozniak");

      it("is put to the referee next to what the answers want", () => {
        expect(decideStep(sure, sure, people, "not_asked")).toEqual({
          agreed: false,
          reason: "needs_referee",
          candidates: [press("e1"), press("e2")],
          held: press("e1"),
        });
        const written = tokens(
          ['{"action":"', 1],
          ["set", 1],
          ['_element_text","ref":"', 1],
          ["e1", 1],
          ['","text":"Hannah Wozniak"}', 1],
        );
        const types = answer(typed, written);
        expect(decideStep(types, types, people, "not_asked")).toMatchObject({
          candidates: [typed, press("e2")],
        });
      });

      it("is pressed when the referee clearly chooses it, and never without", () => {
        expect(decideStep(sure, sure, people, picks(press("e2")))).toEqual({
          agreed: true,
          action: press("e2"),
        });
        expect(decideStep(sure, sure, people, picks(press("e1")))).toEqual({
          agreed: true,
          action: press("e1"),
        });
        for (const referee of [picks(press("e2"), 0.6), picks("none"), "no_answer"] as const) {
          expect(decideStep(sure, sure, people, referee)).toMatchObject({ agreed: false });
        }
      });

      it("is only asked about when the words fit what the answers want too", () => {
        for (const [request, right, echo] of [
          ["open the invoice from Acme", "Invoice 1042 – Acme Corp", "Acme invoice"],
          ["download the report", "Download", "Download the report"],
          ["play the next episode", "Next", "Play next episode"],
        ] as const) {
          const page = input(request, [element("e1", "link", right), element("e2", "link", echo)]);
          expect(decideStep(sure, sure, page, "not_asked")).toMatchObject({
            candidates: [press("e1"), press("e2")],
          });
          const decided = decideStep(sure, sure, page, picks(press("e2")));
          expect(decided).toMatchObject({ agreed: true, action: { action: "ask" } });
          expect(JSON.stringify(decided)).toContain(echo);
          expect(decideStep(sure, sure, page, picks(press("e1")))).toEqual({
            agreed: true,
            action: press("e1"),
          });
        }
      });

      it("is pressed when the owner's words are only in what the answers type", () => {
        const typed = type("e1", "Hannah Wozniak");
        const written = tokens(
          ['{"action":"', 1],
          ["set", 1],
          ['_element_text","ref":"', 1],
          ["e1", 1],
          ['","text":"Hannah Wozniak"}', 1],
        );
        const types = answer(typed, written);
        expect(decideStep(types, types, people, picks(press("e2")))).toEqual({
          agreed: true,
          action: press("e2"),
        });
      });

      it("is only asked about when the wanted control has its words inside, in another form, or none", () => {
        const row = element("e1", "row", "");
        const inRow = element("e3", "text", "Invoice 1042 – Acme Corp", {
          actions: [],
          parent: "e1",
        });
        const pages = [
          input("open the invoice from Acme", [row, inRow, element("e2", "link", "Acme invoice")]),
          input("play the video", [
            element("e1", "button", ""),
            element("e2", "link", "Play video"),
          ]),
          input("log in", [element("e1", "button", "Login"), element("e2", "link", "Log in")]),
          input("sign up", [element("e1", "button", "Signup"), element("e2", "link", "Sign up")]),
          input("downloading the report", [
            element("e1", "button", "Download"),
            element("e2", "link", "Downloading report"),
          ]),
        ];
        for (const page of pages) {
          expect(decideStep(sure, sure, page, "not_asked")).toMatchObject({
            candidates: [press("e1"), press("e2")],
          });
          expect(decideStep(sure, sure, page, picks(press("e2")))).toMatchObject({
            agreed: true,
            action: { action: "ask" },
          });
        }
      });

      it("is only asked about when the owner asked for typing", () => {
        for (const [request, text, field, echo] of [
          ["type thank you", "Thank you", "Message", "Thank you"],
          ["type confirm in the box", "confirm", "", "Confirm"],
          ["look up nike shoes", "nike shoes", "Search", "Nike shoes"],
        ] as const) {
          const page = input(request, [
            element("e1", "text_field", field),
            element("e2", "link", echo),
          ]);
          const types = answer(
            type("e1", text),
            tokens(
              ['{"action":"', 1],
              ["set", 1],
              ['_element_text","ref":"', 1],
              ["e1", 1],
              [`","text":"${text}"}`, 1],
            ),
          );
          expect(decideStep(types, types, page, picks(press("e2")))).toMatchObject({
            agreed: true,
            action: { action: "ask" },
          });
        }
      });

      it("stays out of it when two names fit", () => {
        const two = input("show Sam", [
          element("e1", "link", "Contacts"),
          element("e2", "row", "Sam Reyes"),
          element("e3", "row", "Sam Okafor"),
        ]);
        expect(decideStep(sure, sure, two, "not_asked")).toEqual({
          agreed: true,
          action: press("e1"),
        });
      });

      it("still needs a yes for a risky control", () => {
        const risky = input("delete the old invoices", [
          element("e1", "link", "Contacts"),
          element("e2", "button", "Delete old invoices"),
        ]);
        const decided = decideStep(sure, sure, risky, picks(press("e2")));
        expect(decided).toEqual({ agreed: true, action: press("e2") });
        const context = { shown: ["e1", "e2"], request: risky.request };
        expect(checkPlannerAction(press("e2"), risky.screen, context)).toMatchObject({
          ok: false,
          refusal: "needs_confirmation",
        });
      });

      it("never gets past a question or a confirmation", () => {
        const confirms: PlannerAction = { action: "confirm", ref: "e1", say: "Open it?" };
        for (const referee of ["not_asked", picks(press("e2"))] as const) {
          const asked = answer(asks, begun(1, pressing("e1", 1, 1)));
          expect(decideStep(asked, asked, people, referee)).toMatchObject({ action: asks });
          expect(decideStep(answer(confirms), sure, people, referee)).toMatchObject({
            action: { action: "confirm" },
          });
        }
      });
    });

    it("is never asked about an answer that is missing or cannot be read", () => {
      const [first, ...rest] = pressing("e1", 1);
      const broken = [null, Number.NaN, 0.5].map((logprob) =>
        answer(press("e1"), [{ ...first!, logprob } as never, ...rest]),
      );
      const cutOff = answer(press("e1"), pressing("e1", 1).slice(0, -1));
      const another = answer(press("e1"), pressing("e2", 1));
      const silent = answer(press("e1"), []);
      for (const bad of [...broken, cutOff, another, silent, answer(null)]) {
        for (const referee of ["not_asked", picks(press("e1"))] as const) {
          for (const good of [close, slow]) {
            const decided = decideStep(good, bad, two, referee);
            expect(decided.agreed).toBe(false);
            expect(decided).not.toMatchObject({ reason: "needs_referee" });
          }
        }
      }
    });

    it("has nothing to say about a step that was clear, or when both held back", () => {
      expect(decideStep(sure, sure, two, picks(press("e2")))).toEqual({
        agreed: true,
        action: press("e1"),
      });
      for (const action of [done, asks]) {
        const holds = answer(action, begun(0.3, pressing("e1", 1)));
        expect(decideStep(holds, holds, two, "not_asked")).toEqual({ agreed: true, action });
      }
    });

    it("does not skip the second look at what it chose", () => {
      const off = input("Go on", [
        element("e1", "button", "Save"),
        element("e2", "button", "Close", { enabled: false }),
      ]);
      const decided = decideStep(sure, other, off, picks(press("e2")));
      expect(decided).toMatchObject({ agreed: true, action: { action: "ask" }, held: press("e2") });
    });
  });

  it("keeps a question the model asked itself, however sure it was", () => {
    const asked = answer({ action: "ask", say: "Which one?" }, pressing("e1", 0.1, 0.9));
    expect(decideStep(asked, asked, save, "not_asked")).toMatchObject({
      agreed: true,
      action: asked.action,
    });
  });
});

describe("decideStepOnOne", () => {
  const sure = (ref: string) => answer(press(ref), pressing(ref, 1));
  const people = input("Open Sam", [
    element("e1", "link", "Sam Reyes"),
    element("e2", "link", "Sam Okafor"),
  ]);
  const save = input("Save", [element("e1", "button", "Save"), element("e2", "button", "Close")]);
  const which = { action: "ask", say: 'Do you mean "Sam Reyes" or "Sam Okafor"?' };

  it("goes ahead on the first answer alone when nothing else could be meant", () => {
    for (const second of ["not_in", sure("e2"), answer(null)] as const) {
      expect(decideStepOnOne(sure("e1"), second, save)).toEqual({
        agreed: true,
        action: press("e1"),
      });
    }
  });

  it("waits for the second answer when another control fits too", () => {
    expect(decideStepOnOne(sure("e1"), "not_in", people)).toEqual({
      agreed: false,
      reason: "needs_second",
    });
    expect(decideStepOnOne(sure("e1"), sure("e1"), people)).toEqual({
      agreed: true,
      action: press("e1"),
    });
  });

  it("asks which one when the second answer is another or none", () => {
    for (const second of [sure("e2"), answer(null), answer({ action: "done" })]) {
      expect(decideStepOnOne(sure("e1"), second, people)).toEqual({
        agreed: true,
        action: which,
        held: press("e1"),
      });
    }
  });

  it("does not switch off what is on already on one answer", () => {
    const following = input("Follow them", [element("e1", "button", "Following")]);
    expect(decideStepOnOne(sure("e1"), "not_in", following)).toMatchObject({
      reason: "needs_second",
    });
    expect(decideStepOnOne(sure("e1"), answer({ action: "done" }), following)).toMatchObject({
      action: { action: "ask" },
    });
  });

  it("waits when the first answer was not sure, and never acts on one that cannot be read", () => {
    const unsure = answer(press("e1"), pressing("e1", 0.5));
    expect(decideStepOnOne(unsure, "not_in", save)).toMatchObject({ reason: "needs_second" });
    expect(decideStepOnOne(answer(null), sure("e1"), save)).toMatchObject({ reason: "no_answer" });
    expect(decideStepOnOne(answer(press("e1"), []), sure("e1"), save)).toMatchObject({
      reason: "unsure",
    });
  });

  describe("with several controls of one name", () => {
    const at = (y: number, x = 0) => ({ bounds: { x, y, width: 40, height: 20 } });
    const bare = [
      element("e1", "button", "Save", at(0)),
      element("e2", "button", "Save", at(30)),
      element("e3", "button", "Save", at(60)),
    ];
    const labelled = [
      ...bare,
      element("t1", "text", "Flutter Bye", { actions: [], ...at(0, 60) }),
      element("t2", "text", "Paper Moon", { actions: [], ...at(30, 60) }),
      element("t3", "text", "The Way Home", { actions: [], ...at(60, 60) }),
    ];
    const confirm = (ref: string): PlannerAction => ({ action: "confirm", ref, say: "Save it?" });

    it("goes ahead only when the second answer names the same one", () => {
      for (const [elements, say] of [
        [bare, "Which one do you mean?"],
        [labelled, 'Do you mean the one at "Flutter Bye" or the one at "Paper Moon"?'],
      ] as const) {
        const screen = input("Save", elements);
        expect(decideStepOnOne(sure("e1"), "not_in", screen)).toEqual({
          agreed: false,
          reason: "needs_second",
        });
        expect(decideStepOnOne(sure("e1"), sure("e1"), screen)).toEqual({
          agreed: true,
          action: press("e1"),
        });
        expect(decideStepOnOne(sure("e1"), sure("e2"), screen)).toEqual({
          agreed: true,
          action: { action: "ask", say },
          held: press("e1"),
        });
      }
    });

    it("asks when the second answer names none of them", () => {
      for (const second of [answer(null), answer({ action: "done" })]) {
        expect(decideStepOnOne(sure("e1"), second, input("Save", bare))).toEqual({
          agreed: true,
          action: { action: "ask", say: "Which one do you mean?" },
          held: press("e1"),
        });
      }
    });

    it("asks for the yes in words of its own, about the control and not what a model wrote", () => {
      const wrong: PlannerAction = { action: "confirm", ref: "e1", say: "Save Paper Moon?" };
      const nameless = bare.map((entry) => ({ ...entry, name: "" }));
      for (const [elements, action] of [
        [labelled, { ...wrong, say: 'Should I go ahead with "Save" at "Flutter Bye"?' }],
        [bare, { ...wrong, say: 'Should I go ahead with "Save"?' }],
        [nameless, { action: "ask", say: "Which one do you mean?" }],
      ] as const) {
        for (const [first, second] of [
          [sure("e1"), answer(wrong)],
          [answer(wrong), sure("e1")],
          [answer(wrong), answer(wrong)],
        ] as const) {
          expect(decideStepOnOne(first, second, input("Save", elements))).toMatchObject({
            agreed: true,
            action,
          });
        }
      }
    });

    it("asks before a yes too, and keeps the yes that either answer wanted", () => {
      const screen = input("Save", bare);
      expect(decideStepOnOne(answer(confirm("e1")), "not_in", screen)).toMatchObject({
        reason: "needs_second",
      });
      expect(decideStepOnOne(answer(confirm("e1")), sure("e2"), screen)).toMatchObject({
        action: { action: "ask" },
      });
      for (const [first, second] of [
        [answer(confirm("e1")), sure("e1")],
        [sure("e1"), answer(confirm("e1"))],
      ] as const) {
        expect(decideStepOnOne(first, second, screen)).toEqual({
          agreed: true,
          action: { ...confirm("e1"), say: 'Should I go ahead with "Save"?' },
        });
      }
    });

    it("needs no second answer when the owner named the row", () => {
      const screen = input("Save paper moon", labelled);
      expect(decideStepOnOne(sure("e2"), "not_in", screen)).toEqual({
        agreed: true,
        action: press("e2"),
      });
      expect(decideStepOnOne(sure("e1"), "not_in", screen)).toMatchObject({
        action: { action: "ask" },
      });
    });
  });
});
