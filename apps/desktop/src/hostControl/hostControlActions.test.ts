import { describe, expect, it } from "vite-plus/test";

import {
  isLauncherChord,
  isReservedChord,
  parseKeyCombo,
  planAction,
} from "./hostControlActions.ts";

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
