import { describe, expect, it } from "@effect/vitest";

import {
  checkPlannerAction,
  type PlannerAction,
  type PlannerScreen,
} from "./ComputerPlannerActions.ts";

/** One control in a small dialog that asks about nothing. */
const screenWith = (name: string, role = "button"): PlannerScreen => ({
  snapshot: "s1",
  os: "macos",
  app: "Notes",
  title: "Notes",
  elements: [
    {
      ref: "e1",
      role,
      name,
      bounds: { x: 0, y: 0, width: 10, height: 10 },
      enabled: true,
      focused: false,
      actions: ["press"],
    },
  ],
  truncated: false,
  windows: [],
});
const pressing = (name: string, request?: string, role?: string, approval?: { ref: string }) => {
  const check = checkPlannerAction({ action: "press_element", ref: "e1" }, screenWith(name, role), {
    shown: ["e1"],
    request,
    approval: approval && { ...approval, snapshot: "s1" },
  });
  return check.ok ? "goes ahead" : check.refusal;
};

/** A shortcut or a menu item, on a screen without that control. */
const doing = (action: PlannerAction, request: string, screen: Partial<PlannerScreen> = {}) => {
  const check = checkPlannerAction(
    action,
    { ...screenWith("Notes", "row"), ...screen },
    { shown: ["e1"], request },
  );
  return check.ok ? "goes ahead" : check.refusal;
};

describe("pressing what cancels or closes", () => {
  it.each([
    ["Cancel"],
    ["No, cancel"],
    ["close button"],
    ["Close"],
    ["Close Tab"],
    ["Close (Ctrl+F4)"],
    ["Dismiss"],
    ["Exit"],
    ["Leave page"],
    ["Leave"],
    ["Log Out"],
    ["Logout"],
    ["Sign Out"],
    ["End Call"],
    ["Hang Up"],
    ["x"],
    ["Close", "link"],
    ["Quit Preview", "menu_item"],
    // These lose work, and wait for a yes whatever was said.
    ["Don’t Save"],
    ["Discard draft"],
    ["Revert to Saved"],
  ])("asks before %s when the owner wanted something else", (name, role?: string) => {
    expect(pressing(name, "make a new folder", role)).toBe("needs_confirmation");
  });

  it.each([
    ["Back"],
    ["Undo"],
    ["Not Now"],
    ["Skip"],
    ["Later"],
    ["Sign Up", "link"],
    ["Cancelled"],
    ["Close Friends"],
    ["Exit Full Screen"],
    ["Leave a comment"],
    ["X", "link"],
    ["Closed tickets", "tab"],
    ["Cancel the old internet plan", "list_item"],
  ])("leaves %s alone", (name, role?: string) => {
    expect(pressing(name, "make a new folder", role)).toBe("goes ahead");
  });

  it.each([
    "Cancel",
    "can you close the dialog?",
    "save it and close the window",
    "get rid of that popup",
    "take me back to the list",
    "leave the meeting",
    "I'm done with this",
    "done here, thanks",
    "I'm done with this one, close it",
    "try closing it",
    "press the cancel button",
    "close what I have open",
    "close it without saving",
    "log me out",
    "end this call",
    "hang up",
    "press escape",
    "don't save it",
    "Never mind!",
    "ok, forget it, thanks",
    "never mind this popup",
    "Never mind, I changed my mind",
    "I don't want this",
    "Forget it, close this without making anything",
    "Close this window",
    "cancel that",
    "quit Preview",
    "make a folder and then close the window",
    // Not saving is itself a way of leaving, and the question is over before the leaving starts.
    "don't save, just close it",
    "never mind, cancel that",
    "never mind, close this without saving",
    "show me the report, then close it",
    "find my notes and quit Preview",
    "is it saved? close it",
  ])("goes ahead on “%s”", (request) => {
    expect(pressing("Cancel", request)).toBe("goes ahead");
  });

  it.each([
    "never mind that, make a new one",
    "Forget it. Send it tomorrow",
    "never mind make a new document",
    "don't close it, save it",
    "save it without closing",
    "save it before closing",
    "leave it open",
    "please don't ever close this window, just make a new folder",
    "you should never just close this",
    "do not under any circumstances quit",
    "don't quit without saving",
    "save it without ever closing the window",
    "do not, under any circumstances, close this window",
    "avoid closing the tab and make a new folder",
    "stop it from closing the window",
    "no closing this",
    "won't close, try again",
    "I can't close this",
    "it cannot quit",
    "keep it from closing the window",
    "it keeps closing the window",
    "is there a cancel button?",
    "isn't there a cancel button?",
    "are the close buttons big enough",
    "where is the close button",
    "find the cancel policy on this page",
    "show me the quit option",
    "which one is the cancel button",
    // Asks for it, in words that mostly ask for the opposite.
    "no, cancel that",
    "never mind, don't ever, for any reason, close this",
    "why don't you close it",
    "never mind closing it",
    "change the closing date to Friday",
    "closing costs go in the second column",
    "I'm done with this one, save it",
    "done with this one save it",
    "read me what the cancel button says",
    "what happens when I close this",
    "tell me at the end of the call",
    "leave the title as it is",
    "leave a comment",
    "open the cancellation policy",
    "show the closed tickets",
    "",
  ])("asks on “%s”", (request) => {
    expect(pressing("Cancel", request)).toBe("needs_confirmation");
  });

  it("asks when nobody passed on what the owner said", () => {
    expect(pressing("Cancel")).toBe("needs_confirmation");
  });

  it("goes ahead once the owner said yes to it", () => {
    expect(pressing("Cancel", "make a new folder", "button", { ref: "e1" })).toBe("goes ahead");
  });
});

describe("menus and shortcuts that close or leave", () => {
  const menu = (...path: ReadonlyArray<string>): PlannerAction => ({ action: "choose_menu", path });
  const keys = (combo: string): PlannerAction => ({ action: "press_keys", keys: combo });
  const windows = { os: "windows" } as const;

  it.each([
    [["File", "Close"]],
    [["File", "Close All"]],
    [["Notes", "Quit Notes"]],
    [["Account", "Sign Out"]],
  ])("asks before the menu item %j", (path) => {
    expect(doing(menu(...path), "make a new folder")).toBe("needs_confirmation");
    expect(doing(menu(...path), "close it")).toBe("goes ahead");
  });

  it("goes by the item itself, and not by the menu it is in", () => {
    expect(doing(menu("File", "New Folder"), "make a new folder")).toBe("goes ahead");
    expect(doing(menu("Close Options", "Show Tabs"), "show the tabs")).toBe("goes ahead");
  });

  it.each([
    ["escape"],
    ["Esc"],
    ["cmd+w"],
    ["Command+Shift+W"],
    ["cmd+q"],
    ["cmd+."],
    ["cmd+period"],
    ["escape", windows],
    ["alt+f4", windows],
    ["ctrl+w", windows],
    ["Control+F4", windows],
    ["ctrl+q", windows],
  ])("asks before %s", (combo, screen?: Partial<PlannerScreen>) => {
    expect(doing(keys(combo), "make a new folder", screen)).toBe("needs_confirmation");
    expect(doing(keys(combo), "close this window", screen)).toBe("goes ahead");
  });

  it("lets Escape close an open menu", () => {
    const open = { ...windows, menuMode: true };
    expect(doing(keys("escape"), "make a new folder", open)).toBe("goes ahead");
    expect(doing(keys("ctrl+w"), "make a new folder", open)).toBe("needs_confirmation");
    expect(doing(keys("escape"), "make a new folder", { ...windows, menuMode: false })).toBe(
      "needs_confirmation",
    );
  });

  it.each([
    ["don't print it", "Print"],
    ["don't send it", "Send"],
    ["don't edit it", "Edit"],
    ["don't pause it", "Pause"],
  ])("asks before Cancel in a dialog for %j", (request, step) => {
    const [part] = screenWith("Cancel").elements;
    const elements = [
      { ...part!, ref: "d1", role: "dialog", name: "", actions: [] },
      { ...part!, parent: "d1" },
      { ...part!, ref: "e2", name: step, parent: "d1" },
    ];
    for (const action of [
      { action: "press_element", ref: part!.ref } as const,
      keys("escape"),
      keys("cmd+."),
    ]) {
      expect(doing(action, request, { elements })).toBe("needs_confirmation");
    }
  });

  it("leaves other shortcuts alone", () => {
    expect(doing(keys("cmd+n"), "make a new folder")).toBe("goes ahead");
    expect(doing(keys("ctrl+w"), "delete the last word")).toBe("goes ahead");
    expect(doing(keys("w"), "make a new folder")).toBe("goes ahead");
  });
});
