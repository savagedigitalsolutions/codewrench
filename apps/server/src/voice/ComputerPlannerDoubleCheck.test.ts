import { describe, expect, it } from "@effect/vitest";

import type { PlannerAction, PlannerScreen } from "./ComputerPlannerActions.ts";
import { doubleCheck } from "./ComputerPlannerDoubleCheck.ts";

const bounds = { x: 0, y: 0, width: 10, height: 10 };
const screen: PlannerScreen = {
  os: "macos",
  app: "Notes",
  title: "Notes",
  elements: [
    {
      ref: "e1",
      role: "button",
      name: "Add",
      bounds,
      enabled: true,
      focused: false,
      actions: ["press", "scroll_into_view"],
    },
    {
      ref: "e2",
      role: "text_field",
      name: "Title",
      bounds,
      enabled: true,
      focused: false,
      actions: ["focus", "set_text"],
    },
  ],
  truncated: false,
  windows: [],
};
const press = (ref: string, how?: "press" | "focus" | "scroll_into_view"): PlannerAction => ({
  action: "press_element",
  ref,
  ...(how === undefined ? {} : { how }),
});
const type = (text: string, ref = "e2"): PlannerAction => ({
  action: "set_element_text",
  ref,
  text,
});
const agreed = (plain: PlannerAction, thinking: PlannerAction) =>
  doubleCheck(plain, thinking, screen).agreed;

describe("doubleCheck", () => {
  it("runs the plain answer when both do the same thing", () => {
    expect(doubleCheck(press("e1"), press("e1", "press"), screen)).toEqual({
      agreed: true,
      action: press("e1"),
    });
    expect(agreed(press("e2"), press("e2", "focus"))).toBe(true);
    expect(
      agreed(
        { action: "press_keys", keys: "Shift+Cmd+T" },
        { action: "press_keys", keys: "cmd+shift+t" },
      ),
    ).toBe(true);
    expect(
      agreed(
        { action: "open_target", target: "https://www.example.com/" },
        { action: "open_target", target: "example.com" },
      ),
    ).toBe(true);
  });

  it("asks when two addresses only look alike", () => {
    const open = (target: string): PlannerAction => ({ action: "open_target", target });
    const same = (left: string, right: string) => agreed(open(left), open(right));
    expect(same("https://example.com/Plan", "https://example.com/plan")).toBe(false);
    expect(same("http://example.com/", "https://example.com/")).toBe(false);
    expect(same("http://example.com", "example.com")).toBe(false);
    expect(same("/Users/alex/Plan.pdf", "/Users/alex/plan.pdf")).toBe(false);
    expect(same("https://Example.com/Plan", "example.com/Plan/")).toBe(true);
  });

  it("asks when the control, the way of pressing or the kind of step differs", () => {
    expect(doubleCheck(press("e1"), press("e2"), screen)).toEqual({
      agreed: false,
      reason: "different",
    });
    expect(agreed(press("e1"), press("e1", "scroll_into_view"))).toBe(false);
    expect(agreed(press("e1"), { action: "ask", say: "Which one?" })).toBe(false);
    expect(agreed(press("e1"), { action: "confirm", ref: "e1", say: "Add it?" })).toBe(false);
  });

  it("asks when one side only wants to look", () => {
    expect(agreed({ action: "list_elements", query: "title" }, type("Milk"))).toBe(false);
    expect(agreed({ action: "list_elements" }, press("e1", "scroll_into_view"))).toBe(false);
  });

  it("holds typed text to the letter, apart from the first capital and a closing full stop", () => {
    expect(agreed(type("Buy shelf liners"), type(" buy shelf liners."))).toBe(true);
    expect(agreed(type("Buy shelf liners"), type("Buy shelf liner"))).toBe(false);
    expect(agreed(type("order AB-12"), type("order ab-12"))).toBe(false);
    expect(agreed(type("wait..."), type("wait"))).toBe(false);
    expect(agreed(type("Milk"), type("Milk", "e1"))).toBe(false);
  });

  it("ignores wording that is only said to the owner, but not what a confirmation is for", () => {
    expect(agreed({ action: "ask", say: "Which?" }, { action: "ask", say: "Which one?" })).toBe(
      true,
    );
    expect(
      agreed(
        { action: "list_elements", query: "next" },
        { action: "list_elements", query: "page 2" },
      ),
    ).toBe(true);
    expect(
      agreed(
        { action: "confirm", ref: "e1", say: "Delete?" },
        { action: "confirm", ref: "e2", say: "Delete?" },
      ),
    ).toBe(false);
  });

  it("asks when either side gave no usable answer", () => {
    expect(doubleCheck(null, press("e1"), screen)).toEqual({ agreed: false, reason: "no_answer" });
    expect(doubleCheck(press("e1"), null, screen)).toEqual({ agreed: false, reason: "no_answer" });
  });
});
