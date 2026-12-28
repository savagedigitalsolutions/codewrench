import { describe, expect, it } from "vite-plus/test";

import {
  isLauncherChord,
  keysPressed,
  isReservedChord,
  parseKeyCombo,
  planAction,
  textParts,
  type ActionStep,
} from "./hostControlActions.ts";
import type { HelperModifier } from "./helperProtocol.ts";

const frame = { width: 1280, height: 800, screenWidth: 2560, screenHeight: 1600 };

describe("parseKeyCombo", () => {
  it("reads xdotool-style combos in a fixed modifier order", () => {
    expect(parseKeyCombo("ctrl+shift+t")).toEqual({ key: "t", modifiers: ["control", "shift"] });
    expect(parseKeyCombo("cmd+L")).toEqual({ key: "l", modifiers: ["meta"] });
    expect(parseKeyCombo("Return")).toEqual({ key: "return", modifiers: [] });
    expect(parseKeyCombo("Page_Down")).toEqual({ key: "pagedown", modifiers: [] });
    expect(parseKeyCombo("ctrl++")).toEqual({ key: "+", modifiers: ["control"] });
    expect(parseKeyCombo("shift")).toEqual({ key: "shift", modifiers: [] });
  });

  it("refuses what no helper can press", () => {
    expect(parseKeyCombo("ctrl+launchrocket")).toBeNull();
    expect(parseKeyCombo("a+b")).toBeNull();
    expect(parseKeyCombo("ctrl+")).toBeNull();
  });

  it("keeps the owner's stop shortcuts for the owner", () => {
    expect(isReservedChord(parseKeyCombo("cmd+shift+escape")!)).toBe(true);
    expect(isReservedChord(parseKeyCombo("ctrl+alt+delete")!)).toBe(true);
    expect(isReservedChord(parseKeyCombo("escape")!)).toBe(false);
    expect(isReservedChord(parseKeyCombo("cmd+alt+shift+f9")!)).toBe(true);
    expect(isReservedChord(parseKeyCombo("ctrl+alt+shift+f10")!)).toBe(true);
    expect(planAction({ _tag: "key", combo: "ctrl+shift+esc" }, frame, "mac").kind).toBe("invalid");
  });
});

describe("launcher shortcuts", () => {
  const refused = (combo: string, os: "mac" | "windows") =>
    planAction({ _tag: "key", combo }, frame, os).kind === "invalid";

  it("refuses Spotlight, the Windows key, Run, Start and the app switchers", () => {
    for (const combo of [
      "cmd+space",
      "alt+space",
      "cmd+tab",
      "ctrl+escape",
      "cmd+alt+escape",
      "cmd+alt+d",
      "ctrl+up",
      "f3",
    ]) {
      expect(refused(combo, "mac")).toBe(true);
    }
    for (const combo of ["win", "win+r", "win+s", "super+e", "alt+tab", "ctrl+esc", "alt+escape"]) {
      expect(refused(combo, "windows")).toBe(true);
    }
    expect(refused("cmd+shift+4", "mac")).toBe(true);
  });

  it.each([
    "cmd+ctrl+q",
    "cmd+shift+q",
    "cmd+alt+shift+q",
    "cmd+shift+3",
    "cmd+ctrl+shift+3",
    "ctrl+left",
    "ctrl+right",
    "ctrl+down",
    "f3",
    "ctrl+f3",
    "ctrl+f4",
    "f4",
    "cmd+f3",
    "alt+f3",
    "f11",
    "ctrl+f11",
    "shift+f11",
    "alt+escape",
  ])("refuses what belongs to the Mac itself: %s", (combo) => {
    expect(refused(combo, "mac")).toBe(true);
  });

  it.each(["shift+f3", "shift+f4", "cmd+f4", "alt+f4", "cmd+f11", "alt+f11", "cmd+shift+f11"])(
    "leaves a function key the Mac does not use to the app: %s",
    (combo) => {
      expect(refused(combo, "mac")).toBe(false);
    },
  );

  it("leaves the same keys to the app where they are its own", () => {
    for (const combo of ["ctrl+left", "ctrl+right", "f3", "f11"]) {
      expect(refused(combo, "windows")).toBe(false);
    }
    for (const combo of ["cmd+q", "cmd+3", "cmd+left", "f5"]) {
      expect(refused(combo, "mac")).toBe(false);
    }
  });

  it("keeps ordinary app shortcuts, including Cmd chords on a Mac", () => {
    for (const combo of ["cmd+l", "cmd+s", "cmd+r", "ctrl+tab", "return", "alt+left"]) {
      expect(refused(combo, "mac")).toBe(false);
    }
    for (const combo of ["ctrl+s", "ctrl+l", "alt+left", "ctrl+tab", "f5"]) {
      expect(refused(combo, "windows")).toBe(false);
    }
    expect(isLauncherChord({ key: "r", modifiers: ["meta"] }, "mac")).toBe(false);
    expect(isLauncherChord({ key: "r", modifiers: ["meta"] }, "windows")).toBe(true);
  });

  it("refuses them held down as well", () => {
    expect(
      planAction({ _tag: "hold_key", combo: "cmd+space", seconds: 1 }, frame, "mac").kind,
    ).toBe("invalid");
  });
});

describe("planAction", () => {
  it("maps screenshot pixels to screen units", () => {
    const plan = planAction({ _tag: "left_click", at: { x: 100, y: 50 } }, frame, "mac");
    expect(plan).toMatchObject({ kind: "pointer", targets: [{ x: 200, y: 100 }] });
    if (plan.kind !== "pointer") throw new Error("expected a pointer plan");
    expect(plan.steps.at(-1)).toEqual({
      type: "input",
      event: { type: "button", button: "left", action: "click", x: 200, y: 100 },
    });
  });

  it("holds modifiers around a click and releases them in reverse", () => {
    const plan = planAction(
      { _tag: "left_click", at: { x: 1, y: 1 }, modifiers: "shift+cmd" },
      frame,
      "mac",
    );
    if (plan.kind !== "pointer") throw new Error("expected a pointer plan");
    expect(
      plan.steps.map((step) => (step.type === "input" ? `${step.event.type}` : "wait")),
    ).toEqual(["move", "key", "key", "button", "key", "key"]);
  });

  it("needs a screenshot before pointing", () => {
    expect(planAction({ _tag: "double_click", at: { x: 1, y: 1 } }, null, "mac")).toMatchObject({
      kind: "invalid",
    });
    expect(planAction({ _tag: "screenshot" }, null, "mac")).toEqual({ kind: "screenshot" });
  });

  it("zooms into a region of the screen without moving anything", () => {
    expect(
      planAction({ _tag: "zoom", from: { x: 10, y: 10 }, to: { x: 60, y: 30 } }, frame, "mac"),
    ).toEqual({
      kind: "screenshot",
      region: { x: 20, y: 20, width: 100, height: 40 },
    });
  });

  it("checks both ends of a drag", () => {
    const plan = planAction(
      { _tag: "left_click_drag", from: { x: 0, y: 0 }, to: { x: 640, y: 400 } },
      frame,
      "mac",
    );
    expect(plan).toMatchObject({
      kind: "pointer",
      targets: [
        { x: 0, y: 0 },
        { x: 1280, y: 800 },
      ],
    });
  });

  it("sends typing to the app in front", () => {
    expect(planAction({ _tag: "type", text: "hi" }, null, "mac")).toEqual({
      kind: "keyboard",
      steps: [{ type: "input", event: { type: "text", text: "hi" } }],
    });
  });
});

describe("other displays", () => {
  it("counts from where the picture's display starts", () => {
    const left = { ...frame, displayId: "left", screenX: -2560, screenY: 100 };
    expect(
      JSON.stringify(planAction({ _tag: "mouse_move", at: { x: 10, y: 20 } }, left, "mac")),
    ).toContain('"x":-2540,"y":140');
  });
});

describe("textParts", () => {
  it("keeps the text whole and never splits a composed character", () => {
    const text = "Hello there, this is long 👩‍👩‍👧‍👦 and goes on";
    const parts = textParts(text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(text);
    expect(parts.some((part) => part.includes("👩‍👩‍👧‍👦"))).toBe(true);
  });
});

describe("keysPressed", () => {
  const key = (name: string, action: "press" | "up", ...held: HelperModifier[]): ActionStep => ({
    type: "input",
    event: { type: "key", key: name, modifiers: held, action },
  });
  const text = (value: string): ActionStep => ({
    type: "input",
    event: { type: "text", text: value },
  });
  const none = { return: false, space: false, letters: false, afterTab: "" };

  it("knows what can push a button", () => {
    expect(keysPressed([key("return", "press", "meta")], "mac")).toEqual({ ...none, return: true });
    expect(keysPressed([key("space", "press")], "mac")).toEqual({ ...none, space: true });
    expect(keysPressed([key("delete", "press", "meta")], "mac")).toEqual({
      ...none,
      letters: true,
      deletes: "always",
    });
    expect(keysPressed([key("e", "press")], "mac")).toEqual({ ...none, letters: true });
    expect(
      keysPressed(
        [key("e", "press", "control"), key("return", "up"), { type: "wait", ms: 5 }],
        "mac",
      ),
    ).toEqual(none);
  });
  it.each([
    ["backspace", ["meta"], "always"],
    ["backspace", ["control"], "always"],
    ["delete", ["control"], "always"],
    ["delete", ["shift"], "always"],
    ["delete", [], "bare"],
    ["backspace", [], "bare"],
    ["backspace", ["shift"], "bare"],
    ["d", ["control"], "bare"],
    ["d", ["meta"], undefined],
    ["d", [], undefined],
  ] as const)("knows %s with %j deletes: %s", (name, held, deletes) => {
    expect(keysPressed([key(name, "press", ...held)], "mac").deletes).toBe(deletes);
    expect(keysPressed([key(name, "up", ...held)], "mac").deletes).toBeUndefined();
  });
  it("counts the characters that could press an item of a menu, on Windows only", () => {
    const letters = (steps: ActionStep[]) => keysPressed(steps, "windows").menuLetters;
    expect(letters([key("s", "press")])).toBe(1);
    expect(letters([key("s", "press", "alt")])).toBe(1);
    expect(letters([text("s")])).toBe(1);
    expect(letters([text("a b")])).toBe(2);
    expect(keysPressed([key("s", "press", "alt")], "windows").menuBar).toBe(true);
    expect(keysPressed([text("s")], "windows").menuBar).toBeUndefined();
    expect(letters([key("s", "press", "control")])).toBeUndefined();
    expect(letters([key("down", "press"), key("s", "up")])).toBeUndefined();
    expect(keysPressed([text("s")], "mac").menuLetters).toBeUndefined();
  });
  it("tells which characters those are, for the button that has one as its letter", () => {
    const typed = (steps: ActionStep[]) => keysPressed(steps, "windows").typed;
    expect(typed([key("y", "press")])).toEqual(["y"]);
    expect(typed([key("y", "press", "alt")])).toEqual(["y"]);
    expect(typed([text("a b")])).toEqual(["a", "b"]);
    expect(typed([key("y", "press", "control")])).toBeUndefined();
    expect(keysPressed([text("y")], "mac").typed).toBeUndefined();
  });
  it("knows what opens the selected file on a Mac", () => {
    const opens = (os: "mac" | "windows", name: string, ...held: ReadonlyArray<string>) =>
      keysPressed([key(name, "press", ...(held as ReadonlyArray<never>))], os).opens;
    expect(opens("mac", "o", "meta")).toBe(true);
    expect(opens("mac", "down", "meta")).toBe(true);
    expect(opens("mac", "o")).toBeUndefined();
    expect(opens("mac", "o", "meta", "shift")).toBeUndefined();
    expect(opens("windows", "o", "meta")).toBeUndefined();
  });
  it("reads text across its parts", () => {
    expect(keysPressed([text("a"), text("\n")], "mac")).toEqual({
      ...none,
      return: true,
      letters: true,
    });
    expect(keysPressed([text("a b")], "mac")).toEqual({ ...none, space: true, letters: true });
    expect(keysPressed([text("a\t"), text("b ")], "mac")).toEqual({
      ...none,
      space: true,
      letters: true,
      afterTab: "b ",
    });
  });
});
