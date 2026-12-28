import { describe, expect, it } from "@effect/vitest";

import {
  answerWithoutModel,
  checkPlannerAction,
  isBlockedApp,
  isBlockedScreen,
  normalizeKeys,
  parsePlannerAction,
  type PlannerAction,
  type PlannerApproval,
  type PlannerCheckContext,
  type PlannerElement,
  type PlannerRefusal,
  type PlannerScreen,
  plannerActionJsonSchema,
} from "./ComputerPlannerActions.ts";
import { isRiskyKeys } from "./ComputerPlannerRisk.ts";

const element = (
  ref: string,
  role: string,
  name: string,
  rest: Partial<PlannerElement> = {},
): PlannerElement => ({
  ref,
  role,
  name,
  bounds: { x: 0, y: 0, width: 10, height: 10 },
  enabled: true,
  focused: false,
  actions: ["press"],
  ...rest,
});

const screen: PlannerScreen = {
  os: "macos",
  app: "Google Chrome",
  title: "Contacts",
  address: "https://crm.example/contacts",
  truncated: false,
  windows: [
    { windowId: "w1", app: "Google Chrome", title: "Contacts" },
    { windowId: "w2", app: "Slack", title: "general" },
  ],
  elements: [
    element("e1", "button", "Edit"),
    element("e2", "button", "Merge", { enabled: false }),
    element("e3", "text_field", "Password", { secure: true, actions: ["focus", "set_text"] }),
    element("e4", "text_field", "Name", { actions: ["focus", "set_text"] }),
    element("e5", "button", "Send Contract"),
    element("e6", "list_item", "Send Contract", { actions: ["select"] }),
    element("e7", "text", "Total", { actions: [] }),
  ],
};

const refusal = (
  action: unknown,
  on: PlannerScreen = screen,
  context: Partial<PlannerCheckContext> = {},
): PlannerRefusal | null => {
  const shown = on.elements.map((entry) => entry.ref);
  const check = checkPlannerAction(JSON.stringify(action), on, { shown, ...context });
  return check.ok ? null : check.refusal;
};
const press = (ref: string, how?: string) => ({
  action: "press_element",
  ref,
  ...(how === undefined ? {} : { how }),
});

describe("parsePlannerAction", () => {
  it("reads one whole action", () => {
    expect(parsePlannerAction('{"action":"press_element","ref":"e1"}')).toEqual(press("e1"));
    expect(parsePlannerAction(' {"action":"done"}\n')).toEqual({ action: "done" });
  });

  it.each([
    ["prose", 'Sure: {"action":"done"}'],
    ["two actions", '{"action":"done"}{"action":"done"}'],
    ["a list of actions", '[{"action":"done"}]'],
    ["a cut-off answer", '{"action":"press_element","ref":"e'],
    ["an unknown action", '{"action":"run_shell","command":"ls"}'],
    ["an extra field", '{"action":"press_element","ref":"e1","then":"e2"}'],
    ["a missing field", '{"action":"set_element_text","ref":"e4"}'],
    ["an unknown way of pressing", '{"action":"press_element","ref":"e1","how":"smash"}'],
    ["nothing", ""],
  ])("refuses %s", (_name, raw) => {
    expect(parsePlannerAction(raw)).toBeNull();
    expect(checkPlannerAction(raw, screen, { shown: [] })).toEqual({
      ok: false,
      refusal: "malformed",
    });
  });
});

describe("plannerActionJsonSchema", () => {
  it("lets the model name only the elements it was shown", () => {
    const text = JSON.stringify(plannerActionJsonSchema(["e1", "e4"]));
    expect(text).toContain('"enum":["e1","e4"]');
    expect(JSON.stringify(plannerActionJsonSchema())).not.toContain('"e1"');
  });
});

describe("checkPlannerAction", () => {
  it.each([
    ["a button", press("e1")],
    ["a field", { action: "set_element_text", ref: "e4", text: "Ann" }],
    ["clearing a field", { action: "set_element_text", ref: "e4", text: "" }],
    ["asking first", { action: "confirm", ref: "e5", say: "Send the contract?" }],
    ["a menu", { action: "choose_menu", path: ["File", "Save"] }],
    ["an ordinary app", { action: "launch_app", app: "Notes" }],
  ])("accepts %s", (_name, action) => {
    expect(refusal(action)).toBeNull();
  });

  it.each<[string, unknown, PlannerRefusal]>([
    ["an element that is not there", press("e99"), "unknown_ref"],
    ["a disabled button", press("e2"), "disabled"],
    ["confirming a disabled button", { action: "confirm", ref: "e2", say: "Merge?" }, "disabled"],
    ["typing in a password field", { action: "set_element_text", ref: "e3", text: "x" }, "secure"],
    ["focusing a password field", press("e3", "focus"), "secure"],
    [
      "typing in a button",
      { action: "set_element_text", ref: "e1", text: "x" },
      "unsupported_action",
    ],
    ["pressing plain text", press("e7"), "unsupported_action"],
    ["sending without asking", press("e5"), "needs_confirmation"],
    ["a row that sends", press("e6"), "needs_confirmation"],
    [
      "a delete menu",
      { action: "choose_menu", path: ["File", "Move to Trash"] },
      "needs_confirmation",
    ],
    ["the send shortcut", { action: "press_keys", keys: "Command+Return" }, "needs_confirmation"],
    ["opening a chat app", { action: "launch_app", app: "WhatsApp" }, "blocked_app"],
    [
      "opening a mail site",
      { action: "open_target", target: "https://mail.gmail.com/x" },
      "blocked_app",
    ],
    ["switching to a chat window", { action: "focus_window", windowId: "w2" }, "blocked_app"],
    ["a window that is not there", { action: "focus_window", windowId: "w9" }, "unknown_window"],
    ["an empty menu", { action: "choose_menu", path: [] }, "empty"],
    ["an empty question", { action: "ask", say: " " }, "empty"],
    [
      "far too much text",
      { action: "set_element_text", ref: "e4", text: "x".repeat(4_001) },
      "too_long",
    ],
  ])("refuses %s", (_name, action, expected) => {
    expect(refusal(action)).toBe(expected);
  });

  it("allows a risky button only when the owner approved that same button", () => {
    const seen = { ...screen, snapshot: "s1" };
    const after = (ref: string, snapshot: string, on: PlannerScreen = seen) =>
      refusal(press("e5"), on, { approval: { ref, snapshot } });
    expect(after("e5", "s1")).toBeNull();
    expect(after("e1", "s1")).toBe("needs_confirmation");
  });

  it("forgets a yes once the screen has been read again", () => {
    const later = { ...screen, snapshot: "s2" };
    const approval = { ref: "e5", snapshot: "s1" };
    // The older name of the option is given too, so this also shows the old check failing.
    const context = { approval, approvedRef: "e5" };
    expect(refusal(press("e5"), later, context)).toBe("needs_confirmation");
    expect(refusal(press("e5"), screen, context)).toBe("needs_confirmation");
  });

  it("accepts only the controls the model was shown", () => {
    expect(refusal(press("e1"), screen, { shown: ["e4"] })).toBe("unknown_ref");
    expect(refusal(press("e1"), screen, { shown: ["e1"] })).toBeNull();
  });

  it("refuses to touch a screen that is no longer in front", () => {
    expect(refusal(press("e1"), screen, { frontApp: "Notes" })).toBe("wrong_app");
    expect(refusal({ action: "press_keys", keys: "cmd+s" }, screen, { frontApp: "Notes" })).toBe(
      "wrong_app",
    );
    expect(refusal(press("e1"), screen, { frontApp: "Google Chrome" })).toBeNull();
  });

  it("only talks or leaves while a blocked app is in front", () => {
    const mail = { ...screen, app: "Mail" };
    expect(refusal(press("e1"), mail)).toBe("blocked_app");
    expect(refusal({ action: "press_keys", keys: "cmd+s" }, mail)).toBe("blocked_app");
    expect(refusal({ action: "ask", say: "Mail is off limits. What else?" }, mail)).toBeNull();
    expect(refusal({ action: "launch_app", app: "Notes" }, mail)).toBeNull();
  });

  it("answers for a blocked app or page without asking the model", () => {
    const blocked = [
      { ...screen, app: "Mail" },
      { ...screen, address: "https://www.bankofexample.com/accounts" },
      { ...screen, address: "https://online.examplebank.com/" },
    ];
    for (const front of blocked) {
      const answer = answerWithoutModel(front);
      expect(answer?.action).toBe("ask");
      expect(refusal(answer, front)).toBeNull();
    }
    expect(answerWithoutModel(screen)).toBeNull();
    expect(answerWithoutModel({ ...screen, address: "https://embankment.example" })).toBeNull();
  });
});

describe("the planner's own rules", () => {
  it("knows blocked apps and sites from ordinary ones", () => {
    expect(
      ["Mail", "1Password", "System Settings", "Terminal", "Skype", "Command Prompt"].every(
        isBlockedApp,
      ),
    ).toBe(true);
    expect(["Notes", "Finder", "Microsoft Edge", "Excel"].some(isBlockedApp)).toBe(false);
    expect(isBlockedScreen({ ...screen, address: "https://www.paypal.com/home" })).toBe(true);
    expect(isBlockedScreen({ ...screen, title: "Inbox (3) - Gmail" })).toBe(true);
    // A document about a bank is not a bank.
    const { address: _address, ...file } = screen;
    expect(isBlockedScreen({ ...file, app: "TextEdit", title: "Bank Notes" })).toBe(false);
  });

  it("lets an ordinary page mention a bank, and still refuses a bank", () => {
    const page = (title: string, address?: string) => {
      const { address: _address, ...rest } = screen;
      return isBlockedScreen({
        ...rest,
        app: "Microsoft Edge",
        title,
        ...(address === undefined ? {} : { address }),
      });
    };
    expect(page("UK bank holidays - GOV.UK", "https://www.gov.uk/bank-holidays")).toBe(false);
    expect(page("Northside Food Bank", "https://northsidefood.example/")).toBe(false);
    // The address says nothing, so the title decides.
    expect(page("UK bank holidays - GOV.UK")).toBe(true);
    expect(page("UK bank holidays - GOV.UK", " ")).toBe(true);
    expect(page("Accounts · Harborline Bank", "https://online.harborline.example/")).toBe(true);
    expect(page("Harborline Bank: Log in", "https://online.harborline.example/")).toBe(true);
    expect(page("Welcome", "https://harborlinebank.example/")).toBe(true);
    // Only "bank" is let through.
    expect(page("Checkout", "https://shop.example/basket")).toBe(true);
    expect(page("Online Banking", "https://online.harborline.example/")).toBe(true);
  });

  it("refuses a password vault wherever it is hosted", () => {
    const at = (address: string, title = "All items") =>
      isBlockedScreen({ ...screen, app: "Google Chrome", address, title });
    expect(at("https://pw.home.example/#/vault", "Vaultwarden Web")).toBe(true);
    expect(at("https://vault.keyring.example/items")).toBe(true);
    expect(at("https://passwords.example.com/")).toBe(true);
    expect(at("http://vault:8200/ui")).toBe(true);
    expect(at("https://owner@vault.example.com:8443/")).toBe(true);
    expect(isBlockedApp("Vaultwarden")).toBe(true);
    expect(refusal({ action: "open_target", target: "vault.example.com" })).toBe("blocked_app");
    // Not a vault someone hosts: the word is elsewhere in the address, or part of a longer name.
    expect(at("https://gym.example/vault", "Vault Exercises")).toBe(false);
    expect(at("https://vaulting.example/", "Pole Vaulting")).toBe(false);
  });

  it("treats spellings of one shortcut as the same", () => {
    expect(normalizeKeys("Shift+Command+S")).toBe(normalizeKeys("cmd+shift+s"));
    expect(normalizeKeys("Return")).toBe("enter");
  });
});

/** One control on an ordinary page, and what the check says to pressing it. */
const pressing = (
  name: string,
  { role = "button", how, ...rest }: Partial<PlannerElement> & { readonly how?: string } = {},
) => refusal(press("r1", how), { ...screen, elements: [element("r1", role, name, rest)] });

describe("what waits for the owner's yes", () => {
  it.each(["press", "focus", "show_menu", "expand", "select"] as const)(
    "holds a risky button for %s",
    (how) => {
      const actions = ["press", "focus", "show_menu", "expand", "select"] as const;
      expect(pressing("Send", { how, actions })).toBe("needs_confirmation");
      expect(pressing("Next Page", { how, actions })).toBeNull();
    },
  );

  it("lets a risky button be scrolled to, which presses nothing", () => {
    expect(pressing("Send", { how: "scroll_into_view", actions: ["scroll_into_view"] })).toBeNull();
  });

  it.each<[string, string, Partial<PlannerElement>]>([
    ["a toolbar button", "Delete", { role: "toolbar_button" }],
    ["a tab", "Publish", { role: "tab" }],
    ["a checkbox", "Delete account", { role: "checkbox" }],
    ["a button that can only be selected", "Send Contract", { actions: ["select"] }],
    ["a long name", "Yes, send this contract to every client on the list", {}],
    ["a long name that deletes", "Permanently delete all of the photos in this gallery", {}],
    ["a long name that pays", "Continue and pay the full balance of this invoice", {}],
    ["a long name that publishes", "Save and publish these changes to the live website", {}],
    ["another form of the word", "Sends", {}],
    ["another language", "Enviar", {}],
    ["another alphabet", "Отправить", {}],
    ["letters that only look Latin", "Sеnd", {}],
    ["spaced letters", "S e n d", {}],
    ["a button with no name", "", {}],
  ])("holds %s", (_name, name, rest) => {
    expect(pressing(name, rest)).toBe("needs_confirmation");
  });

  it.each([
    "Save",
    "Like post by Ann",
    "Trashy Novels",
    "Sender",
    "Send to Back",
    "Payment History",
  ])("leaves %s alone", (name) => {
    expect(pressing(name)).toBeNull();
  });

  it.each(["How to delete a photo", "Learn more: Delete", "About sending invoices, send"])(
    "takes %s for an explanation only on a link",
    (name) => {
      expect(pressing(name, { role: "link" })).toBeNull();
      expect(pressing(name, { role: "button" })).toBe("needs_confirmation");
    },
  );

  it("leaves a field to type in and a name in another alphabet alone", () => {
    expect(
      pressing("Send to", { role: "text_field", how: "focus", actions: ["focus"] }),
    ).toBeNull();
    expect(pressing("Олена Коваль", { role: "row" })).toBeNull();
  });

  it("reads the question beside a button that only says OK", () => {
    const asking = (question: string) =>
      refusal(press("r1"), {
        ...screen,
        elements: [element("r1", "button", "OK"), element("r2", "text", question)],
      });
    expect(asking("Delete 14 photos?")).toBe("needs_confirmation");
    expect(asking("This cannot be undone.")).toBe("needs_confirmation");
    expect(asking("Your settings are up to date.")).toBeNull();
  });

  it("checks every item of a menu path", () => {
    const menu = (...path: ReadonlyArray<string>) => refusal({ action: "choose_menu", path });
    expect(menu("Delete", "All Notes")).toBe("needs_confirmation");
    expect(menu("Delete", "All Messages")).toBe("needs_confirmation");
    expect(menu("File", "Send", "As PDF")).toBe("needs_confirmation");
    expect(menu("View", "Columns")).toBeNull();
  });
});

describe("keys that wait for the owner's yes", () => {
  const keysOn = (keys: string, on: PlannerScreen) => refusal({ action: "press_keys", keys }, on);
  const focusedOn = (role: string, name: string, rest: Partial<PlannerElement> = {}) => ({
    ...screen,
    elements: [element("r1", role, name, { focused: true, ...rest })],
  });
  const { address: _address, ...app } = screen;
  const inApp = (name: string, elements: ReadonlyArray<PlannerElement> = []) => ({
    ...app,
    app: name,
    title: name,
    elements,
  });

  it.each(["enter", "Return", "kp_enter", "space", "shift+enter"])(
    "holds %s while a risky button has the keyboard",
    (keys) => {
      expect(keysOn(keys, focusedOn("button", "Send"))).toBe("needs_confirmation");
    },
  );

  it("holds a Tab that could stop on a risky button before Enter", () => {
    const elements = [
      element("r1", "text_field", "Subject", { focused: true, actions: ["set_text"] }),
      element("r2", "button", "Send"),
    ];
    expect(isRiskyKeys("tab enter", { ...screen, elements })).toBe(true);
    expect(keysOn("tab", { ...screen, elements })).toBeNull();
  });

  it("leaves Enter and Space alone where they send nothing", () => {
    expect(keysOn("enter", focusedOn("button", "Next Page"))).toBeNull();
    expect(keysOn("space", focusedOn("text_field", "Notes"))).toBeNull();
    const elements = [
      element("r1", "text_field", "Search", { focused: true, actions: ["set_text"] }),
      element("r2", "button", "Send"),
    ];
    expect(keysOn("enter", { ...screen, elements })).toBeNull();
  });

  it("holds the send shortcut anywhere in the string", () => {
    expect(isRiskyKeys("cmd+enter escape", screen)).toBe(true);
  });

  it.each([
    "cmd+space",
    "Command + Space",
    "cmd+tab",
    "cmd+shift+tab",
    "alt+tab",
    "win",
    "Windows",
    "cmd",
    "ctrl+alt+del",
    "ctrl+alt+delete",
    "CR",
    "RET",
    "LF",
    "\u23CE",
    "\u21A9",
    "\u21B5",
    "\u2318\u23CE",
    "cmd+\u21A9",
    "\u2318\u232B",
    "\u232B",
    "\u2423",
    "spacebar",
    "ctl+enter",
    "bksp",
    "numpadenter",
    "cmd-delete",
    "enter enter",
    "cmd s",
    "cmd+shift",
    "cmd+s+d",
    "cmd+",
    "\uFF44",
  ])("refuses system shortcuts, and keys the desktop does not know by that name: %s", (keys) => {
    expect(keysOn(keys, focusedOn("button", "Send"))).toBe("unsafe_keys");
    expect(keysOn(keys, focusedOn("text_field", "Notes"))).toBe("unsafe_keys");
  });

  it("leaves the system its own shortcuts, by the system in front", () => {
    const on = (os: PlannerScreen["os"]) => ({ ...focusedOn("text_field", "Notes"), os });
    for (const keys of ["ctrl+esc", "ctrl+shift+escape", "cmd+opt+esc", "command+alt+escape"]) {
      expect(keysOn(keys, on("macos"))).toBe("unsafe_keys");
      expect(keysOn(keys, on("windows"))).toBe("unsafe_keys");
    }
    for (const keys of ["win+e", "win+r", "win+l", "cmd+s", "meta+up", "super+shift+s"]) {
      expect(keysOn(keys, on("windows"))).toBe("unsafe_keys");
    }
    expect(keysOn("ctrl+up", on("macos"))).toBe("unsafe_keys");
    for (const keys of ["cmd+s", "up", "cmd+up"]) {
      expect(keysOn(keys, on("macos"))).toBeNull();
    }
    for (const keys of ["ctrl+s", "up", "ctrl+up"]) {
      expect(keysOn(keys, on("windows"))).toBeNull();
    }
    // Escape is no system shortcut. It asks because it can close what is in front.
    expect(keysOn("escape", on("macos"))).toBe("needs_confirmation");
    expect(keysOn("escape", on("windows"))).toBe("needs_confirmation");
  });

  it.each([
    ["Finder", "cmd+backspace"],
    ["Photos", "cmd+backspace"],
    ["Notes", "command + Delete"],
    ["Photos", "delete"],
    ["Calendar", "backspace"],
    ["File Explorer", "shift+del"],
  ])("holds a delete in %s: %s", (name, keys) => {
    expect(keysOn(keys, inApp(name))).toBe("needs_confirmation");
  });

  it("holds a delete that comes after leaving the field", () => {
    const field = [element("r1", "text_field", "Title", { focused: true, actions: ["set_text"] })];
    expect(isRiskyKeys("escape cmd+backspace", inApp("Photos", field))).toBe(true);
    expect(isRiskyKeys("tab cmd+backspace", inApp("Photos", field))).toBe(true);
  });

  it.each(["delete", "backspace", "cmd+backspace"])(
    "holds %s on a page with a row selected, unless a field has the keyboard",
    (keys) => {
      const row = element("r1", "row", "Order 12", { selected: true });
      const on = (...rest: ReadonlyArray<PlannerElement>) => ({
        ...screen,
        elements: [row, ...rest],
      });
      expect(keysOn(keys, on())).toBe("needs_confirmation");
      expect(keysOn(keys, on(element("r2", "web_area", "Orders", { focused: true })))).toBe(
        "needs_confirmation",
      );
      expect(keysOn(keys, on(element("r2", "button", "Next", { focused: true })))).toBe(
        "needs_confirmation",
      );
      const field = element("r2", "text_field", "Note", { focused: true, actions: ["set_text"] });
      expect(keysOn(keys, on(field))).toBeNull();
    },
  );

  it.each(["a\n", "\n", "a\r", "\t", "a\u0000", "a\u2028", "\u007f"])(
    "refuses a control character in keys: %j",
    (keys) => {
      expect(keysOn(keys, focusedOn("button", "Send"))).toBe("unsafe_keys");
      expect(keysOn(keys, focusedOn("text_field", "Notes"))).toBe("unsafe_keys");
    },
  );

  it("holds Windows' other delete shortcut on a selected file", () => {
    const files = { ...inApp("File Explorer"), os: "windows" as const };
    expect(keysOn("ctrl+d", files)).toBe("needs_confirmation");
    expect(keysOn("ctrl+c", files)).toBeNull();
  });

  it.each(["Finder", "TextEdit", "Photos"])("leaves deleting text in %s alone", (name) => {
    const field = [element("r1", "text_area", "Body", { focused: true, actions: ["set_text"] })];
    for (const keys of ["backspace", "delete", "cmd+backspace", "alt+backspace"]) {
      expect(keysOn(keys, inApp(name, field))).toBeNull();
    }
  });
});

describe("open_target", () => {
  const windows = { ...screen, os: "windows" } as const;
  /** On the system the path is written for. */
  const open = (target: string) =>
    refusal({ action: "open_target", target }, /^[a-z]:[\\/]/iu.test(target) ? windows : screen);

  it.each([
    ["a sign a web address reads as its own", "~/Desktop/a.sh#/"],
    ["a sign a web address reads as its own", "~/Desktop/a.sh?x/"],
    ["a sign a web address reads as its own", "~/Desktop/a.sh%20/"],
    ["a sign a web address reads as its own", "~/Desktop/run%2Ecommand/"],
    ["a sign a web address reads as its own", "~/Desktop/%2e%2e/"],
    ["a sign a web address reads as its own", "~/Desktop/a.sh;x/"],
    ["the same in a folder further up", "~/Desktop/a%2Fb/Plan.pdf"],
    ["the same in a file's name", "/Users/alex/Documents/Invoice #12.pdf"],
    ["the same in a bare name", "Invoice #12.pdf"],
    ["the same in an app's path", "/Applications/Numbers%2F.app"],
    ["a question mark that only looks like a semicolon", "~/Desktop/a.sh\u037Ex/"],
    ["a full-width sign", "~/Desktop/a.sh\uFF05\uFF12\uFF10/"],
    ["a full-width slash", "~/Desktop\uFF0Fa/"],
    ["a fraction slash", "~/Desktop/a\u2044b/"],
    ["a division slash", "~/Desktop/a\u2215b/"],
    ["a full-width backslash", "C:\\Users\\a\uFF3Cb\\"],
    ["a set minus", "C:\\Users\\a\u2216b\\"],
    ["a full-width dot", "~/Desktop/run\uFF0Ecommand/"],
    ["a one-dot leader", "~/Desktop/run\u2024command/"],
    ["dots in one character", "~/Desktop/\u2025/"],
    ["an ideographic dot", "~/Desktop/run\u3002command/"],
    ["a look-alike in a bare name", "run\uA4F8command"],
    ["a big slash", "~/Desktop/a\u29F8b/"],
    ["a very heavy slash", "~/Desktop/a\u{1F67C}b/"],
    ["a slash laid over a letter", "~/Desktop/a\u0338b/"],
    ["a dotted operator", "~/Desktop/run\u22C5command/"],
    ["a Hebrew colon", "~/Desktop/a\u05C3b/"],
    ["a backslash on a Mac", "~/Desktop/a\\b.pdf"],
    ["a path from the top of any Windows disk", "\\Windows\\notes.txt"],
    ["a trailing dot", "C:\\Users\\Alex\\Documents\\Spring.\\"],
    ["a trailing space", "~/Documents/Spring /"],
    ["a trailing space nobody would see", "~/Documents/Spring\u00A0/"],
    ["a space after the whole path", "~/Documents/Plan.pdf "],
    ["a stream", "C:\\Users\\Alex\\Documents\\Plan.pdf:x.pdf"],
    ["a stream on a folder", "C:\\Users\\Alex\\Documents\\Spring::$INDEX_ALLOCATION\\"],
    ["a second drive letter", "C:\\C:\\Plan.pdf"],
    ["a path from the folder a drive is in", "C:Plan.pdf"],
    ["a device", "C:\\Users\\Alex\\Documents\\NUL.txt"],
    ["an app's own folder", "~/AppData/Roaming/notes.txt"],
  ])("refuses a path with %s: %s", (_why, target) => {
    expect(open(target)).toBe("unsafe_target");
  });

  it.each([
    "~/Documents/Jos\u00E9 & Zo\u00EB/",
    "~/Documents/Jose\u0301/Plan.pdf",
    "~/Documents/A+B (final), v2 [new] $5 = 50!/Plan.pdf",
    "~/Pictures/Screenshot 2026-12-24 at 1.02.03\u202FPM.png",
    "~/Pictures/\u2764\uFE0F Wedding/",
    "~/Documents/2\u00AA Boda \u00BD Day/Plan.pdf",
    "~/Documents/\u7D50\u5A5A\u5F0F/",
    "~/Pictures/8\u00D710 Prints/",
    "~/Documents/\u201CJos\u00E9\u2019s\u201D \u2013 Pla\u00E7a del Col\u00B7legi/",
    "~/Pictures/\u{1F44D}\u{1F3FD} Picks/",
    "~/Documents/\u00A1Vivan los Novios!/",
    "\u00A1Vivan los Novios.pdf",
    "\u00BFQui\u00E9n Viene.pdf",
    "~/Documents/\u65B0\u90CE\u3001\u65B0\u5A66/",
    "\u65B0\u90CE\u3001\u65B0\u5A66.pdf",
    "~/Documents/Raw \u2192 Edited/",
    "Raw \u2192 Edited.pdf",
    "~/Documents/Ceremony \u2022 Reception.pdf",
    "Ceremony \u2022 Reception.pdf",
  ])("still opens an ordinary name: %s", (target) => {
    expect(open(target)).toBeNull();
  });

  it.each([
    "/Users/alex/Documents/nul.txt",
    "nul.txt",
    "con.pdf",
    "COM1.txt",
    "/Users/alex/Documents/a*.pdf",
    "/PROGRA~1/x/notes.txt",
    "/ProgramData/x/notes.json",
    "/Windows/notes.txt",
    "/Users/alex/Documents/notes.txt",
    "~/Documents/nul.txt",
    "~/DOCUME~1/notes.txt",
  ])("follows the rules of Windows on a Windows screen: %s", (target) => {
    const on = { ...screen, os: "windows" } as const;
    expect(refusal({ action: "open_target", target }, on)).toBe("unsafe_target");
  });

  it.each([
    "C:\\Users\\Alex",
    "C:\\Users\\Alex\\Documents\\Plan.pdf",
    "C:/Users/Alex/Documents/Spring/",
    "C:\\Users\\Alex\\Documents\\page.html",
  ])("opens no drive on a Mac: %s", (target) => {
    expect(refusal({ action: "open_target", target }, screen)).toBe("unsafe_target");
    expect(open(target)).not.toBe("unsafe_target");
  });

  it("still opens ordinary Windows paths and names", () => {
    const on = { ...screen, os: "windows" } as const;
    for (const target of ["C:\\Users\\Alex\\Documents\\Plan.pdf", "~/Downloads", "Plan.pdf"]) {
      expect(refusal({ action: "open_target", target }, on)).toBeNull();
    }
  });

  it.each([
    "notes.txt/../../etc/hosts",
    "report.pdf/../../x",
    "file.pdf/x.command",
    "notes.txt\\..\\x",
    "page.html/x",
    "Plan.pdf#x",
    "Plan.pdf?x",
    "notes.txt/",
    "logo.ai.pdf/x",
  ])("takes no path that starts with a file for a web address: %s", (target) => {
    expect(open(target)).toBe("unsafe_target");
  });

  it.each([
    ["example.com/a%2esh#x", "https://example.com/a%2esh#x"],
    ["example.com/../../etc/hosts", "https://example.com/etc/hosts"],
    ["example.com", "https://example.com/"],
    ["https://example.com\\a", "https://example.com/a"],
    ["https://example.com/a?b=c", "https://example.com/a?b=c"],
    // Endings of files and apps that are endings of sites too.
    ["claude.ai", "https://claude.ai/"],
    ["perplexity.ai", "https://perplexity.ai/"],
    ["claude.ai/chat", "https://claude.ai/chat"],
    ["https://example.md/docs", "https://example.md/docs"],
    ["example.md", "example.md"],
    ["web.app/x", "https://web.app/x"],
    ["https://studio.web.app", "https://studio.web.app/"],
    ["Safari.app", "Safari.app"],
    // Not addresses: these come back as they were.
    ["Plan.pdf", "Plan.pdf"],
    ["~/Downloads", "~/Downloads"],
    ["Numbers", "Numbers"],
  ])("hands on the address that was judged: %s", (target, judged) => {
    const check = checkPlannerAction({ action: "open_target", target }, screen, { shown: [] });
    expect(check).toEqual({ ok: true, action: { action: "open_target", target: judged } });
  });

  describe("a folder without its last slash", () => {
    const check = (target: string, os: "windows" | "macos") =>
      checkPlannerAction({ action: "open_target", target }, { ...screen, os }, { shown: [] });
    const to = (target: string) => ({ ok: true, action: { action: "open_target", target } });

    it.each([
      // Alone, Windows may start D:\\Jobs.exe for the first one.
      ["D:\\Jobs", "D:\\Jobs\\"],
      ["D:\\Jobs\\", "D:\\Jobs\\"],
      ["D:/Jobs", "D:/Jobs\\"],
      ["D:\\Jobs\\2026.12.23", "D:\\Jobs\\2026.12.23\\"],
      ["D:\\Jobs\\A. Reed Wedding", "D:\\Jobs\\A. Reed Wedding\\"],
      ["C:\\Users\\Alex", "C:\\Users\\Alex\\"],
      ["~/Downloads", "~/Downloads/"],
      ["~/Documents/Spring", "~/Documents/Spring/"],
    ])("goes out closed on Windows: %s", (target, closed) => {
      expect(check(target, "windows")).toEqual(to(closed));
      expect(check(closed, "windows")).toEqual(to(closed));
    });

    it("leaves a file, an address and an app as they are", () => {
      for (const target of ["D:\\Jobs\\Plan.pdf", "https://example.com/jobs", "Numbers"]) {
        expect(check(target, "windows")).toEqual(to(target));
      }
    });

    it.each([
      "D:\\Jobs.exe",
      "D:\\Jobs.exe\\",
      "D:\\Jobs.exe.",
      "D:\\Jobs.exe ",
      "D:\\Jobs.com",
      "D:\\Jobs ",
      "D:\\Jobs.",
      "D:\\Jobs\\..",
      "D:\\Jobs:run",
      "C:\\Windows\\System32\\calc",
      "\\\\server\\Jobs",
    ])("starts no program and goes nowhere else: %s", (target) => {
      expect(check(target, "windows")).toEqual({ ok: false, refusal: "unsafe_target" });
    });

    it("does not open a blocked app's name", () => {
      expect(check("D:\\Tools\\Slack", "windows")).toEqual(check("D:\\Tools\\Slack\\", "windows"));
    });

    it("changes nothing on a Mac", () => {
      expect(check("~/Downloads", "macos")).toEqual(to("~/Downloads"));
      for (const target of ["~/Documents/Spring", "/Users/alex/tool"]) {
        expect(check(target, "macos")).toEqual({ ok: false, refusal: "unsafe_target" });
      }
    });
  });

  it("takes a name for the file on the screen before it takes it for a site", () => {
    const { address: _address, ...rest } = screen;
    const folder = { ...rest, app: "Finder", title: "Brand", windows: [] };
    const shows = (role: string) => ({ ...folder, elements: [element("r1", role, "Logo.ai")] });
    const opened = (target: string, on: PlannerScreen) => {
      const check = checkPlannerAction({ action: "open_target", target }, on, { shown: [] });
      return check.ok && check.action.action === "open_target" ? check.action.target : check;
    };
    const site = "https://logo.ai/";
    expect(opened("logo.ai", folder)).toBe(site);
    expect(opened("logo.ai", shows("row"))).toBe("logo.ai");
    expect(opened("logo.ai", shows("link"))).toBe(site);
    expect(opened("logo.ai/x", shows("row"))).toEqual({ ok: false, refusal: "unsafe_target" });
    const title = "logo.ai \u2014 Edited";
    expect(opened("logo.ai", { ...folder, title })).toBe("logo.ai");
    const window = { windowId: "w1", app: "Adobe Illustrator", title };
    expect(opened("logo.ai", { ...folder, windows: [window] })).toBe("logo.ai");
    // In a browser it is the title of the site.
    expect(opened("logo.ai", { ...screen, title })).toBe(site);
    expect(opened("logo.ai", { ...folder, windows: [{ ...window, app: "Safari" }] })).toBe(site);
    // The file may be in the part that was not read.
    const cut = { ...folder, truncated: true };
    expect(opened("logo.ai", cut)).toBe("logo.ai");
    expect(opened("logo.ai/x", cut)).toEqual({ ok: false, refusal: "unsafe_target" });
    expect(opened("web.app/x", cut)).toEqual({ ok: false, refusal: "unsafe_target" });
    expect(opened("https://logo.ai", cut)).toBe(site);
    expect(opened("example.com", cut)).toBe("https://example.com/");
    // A capital makes it a file, as with an app.
    for (const file of ["Logo.ai", "logo.AI", "Brand-Logo.ai"]) {
      expect(opened(file, folder)).toBe(file);
      expect(opened(`${file}/x`, folder)).toEqual({ ok: false, refusal: "unsafe_target" });
    }
    expect(opened("https://Logo.ai", folder)).toBe(site);
    // This one is a document wherever it is said.
    for (const on of [folder, cut, screen]) expect(opened("readme.md", on)).toBe("readme.md");
  });

  it("judges such a name as an address", () => {
    expect(open("Terminal.app/x")).toBe("blocked_app");
    expect(open("claude.ai@evil.example/")).toBe("unsafe_target");
    expect(open("run.sh/x")).toBe("unsafe_target");
    expect(open("example.md/docs")).toBe("unsafe_target");
  });

  it.each(["Studio.app/x", "Studio.App/x", "studio.web.app", "studio.web.app/x", "a.Tool.app"])(
    "takes no app for a site: %s",
    (target) => {
      expect(open(target)).toBe("unsafe_target");
    },
  );

  it.each("ps1 psm1 csh dylib msp ocx sys scf ahk".split(" "))(
    "takes no folder or address that ends like a program: %s",
    (ending) => {
      expect(open(`~/Desktop/run.${ending}/`)).toBe("unsafe_target");
      expect(open(`run.${ending}`)).toBe("unsafe_target");
    },
  );

  it.each([
    "/Volumes/Macintosh HD/etc/notes.txt",
    "/Volumes/Macintosh HD/tmp/notes.txt",
    "/volumes/Macintosh HD/usr/notes.txt",
    "/Volumes/Macintosh HD/users/alex/library/notes.txt",
    "/Volumes/Macintosh HD/Users/alex/Library/notes.txt",
    "/Volumes/Macintosh HD/Volumes/Macintosh HD/private/notes.txt",
    "/Volumes/Macintosh HD/ETC/notes.txt",
    "/Volumes/Macintosh HD/PRIVATE/notes.txt",
    "/Volumes/Macintosh HD/System/notes.txt",
    "/Volumes/Macintosh HD/Library/2026/a.jpg",
    "/Volumes/macintosh hd/library/",
    "/Volumes/Macintosh HD - Data/Library/notes.txt",
    "/Volumes/Studio Drive/Volumes/Macintosh HD/System/notes.txt",
    // Another disk with a system on it.
    "/Volumes/Studio Drive/Etc/notes.txt",
    "/Volumes/Studio Drive/VAR/log/notes.txt",
    "/Volumes/Studio Drive/Private/notes.txt",
    "/Volumes/Studio Drive/PRIVATE/etc/notes.txt",
    "/Volumes/Studio Drive/PRIVATE/VAR/notes.txt",
    "/Volumes/Studio Drive/Library/LaunchAgents/a.json",
    "/Volumes/Studio Drive/library/launchdaemons/",
    "/Volumes/Studio Drive/Library/Application Support/x/notes.txt",
    "/Volumes/Studio Drive/Library/Preferences/",
    "/Volumes/Studio Drive/System/Library/notes.txt",
    "/Volumes/Studio Drive/System/Volumes/Data/notes.txt",
  ])("finds the system's folders through the list of disks: %s", (target) => {
    expect(open(target)).toBe("unsafe_target");
  });

  it.each([
    "/Volumes/Studio Drive/Weddings/Plan.pdf",
    "/Volumes/Untitled/PRIVATE/M4ROOT/CLIP/C0001.MP4",
    "/Volumes/Studio Drive/Library/2026/a.jpg",
    "/Volumes/Studio Drive/Archive/System/notes.txt",
    "/Volumes/Studio Drive/System/notes.txt",
    "/Volumes/Studio Drive/Library/",
    "/Volumes/Studio Drive/Library/Audio/Take 1.wav",
    "/Volumes/Untitled/PRIVATE/",
    "/Volumes/Macintosh HD/Volumes/Studio Drive/System/notes.txt",
    "/Volumes/Macintosh HD/Users/alex/Documents/Plan.pdf",
  ])("still opens an ordinary folder on another disk: %s", (target) => {
    expect(open(target)).toBeNull();
  });

  it.each(["/PRIVATE/notes.txt", "/Library/notes.txt", "/ETC/notes.txt"])(
    "takes the disk in use at its word in any case: %s",
    (target) => {
      expect(open(target)).toBe("unsafe_target");
    },
  );

  it("leaves web addresses their signs", () => {
    expect(open("https://example.com/a%20b;c?d=e#f")).toBeNull();
    expect(open("example.com/a%20b;c?d=e#f")).toBeNull();
  });

  it.each([
    "~/Desktop/run.command/",
    "~/Desktop/a.sh/",
    "~/Desktop/a.sh///",
    "/Users/alex/Desktop/a.py/",
    "C:\\Users\\a\\x.exe\\",
    "C:\\Users\\a\\x.exe\\\\",
    "C:\\Users\\a\\x.exe. .\\",
    "C:\\Users\\a\\x.com\\",
    "C:/Users/a/x.bat/",
  ])("does not take the program %s for a folder", (target) => {
    expect(open(target)).toBe("unsafe_target");
  });

  it.each([
    "~/Desktop/2026.12.23/",
    "~/Documents/A. Reed Wedding/",
    "~/Documents/Spring//",
    "C:\\Users\\Alex\\Documents\\Spring\\",
    "C:\\Users\\Alex\\Documents\\Spring\\\\",
    "~/",
  ])("opens the folder %s", (target) => {
    expect(open(target)).toBeNull();
  });

  it("asks about a folder with an ending it does not know", () => {
    expect(open("~/Documents/Reed.Jones/")).toBe("needs_confirmation");
  });

  it("does not lose a step up while it strips the end of a path", () => {
    expect(open("C:\\Users\\Alex\\..")).toBe("unsafe_target");
    expect(open("~/Documents/../")).toBe("unsafe_target");
  });

  it("treats an app the same with and without a closing slash", () => {
    for (const end of ["", "/", "//"]) {
      expect(open(`/Applications/Safari.app${end}`)).toBeNull();
      expect(open(`/Applications/Warp.app${end}`)).toBe("blocked_app");
      expect(open(`~/Downloads/Tool.app${end}`)).toBe("unsafe_target");
    }
  });

  it.each([
    "https://example.com/a?b=c",
    "http://localhost:3000/",
    "example.com",
    "www.example.com/Path",
    "Numbers",
    "Safari.app",
    "/Applications/Safari.app",
    "/Users/alex/Documents/Run Sheet.docx",
    "~/Downloads",
    "/Users/alex/Pictures/Spring/",
    "C:\\Users\\Alex",
    "C:\\Users\\Alex\\Documents\\Plan.pdf",
  ])("opens %s", (target) => {
    expect(open(target)).toBeNull();
  });

  it.each([
    "mailto:ann@example.com",
    "sms:5550100",
    "imessage:ann@example.com",
    "file:///Users/alex/Documents/plan.pdf",
    "javascript:alert(1)",
    " JavaScript:alert(1)",
    "ms-settings:privacy",
    "x-apple.systempreferences:com.apple.preference.security",
    "tel:5550100",
    "data:text/html,hi",
    "https://example.com@evil.example/",
    "/Users/alex/Downloads/setup.sh",
    "/Users/alex/Downloads/run.command",
    "/Users/alex/Downloads/Helper.app",
    "/Applications/Safari.app/Contents/MacOS/Safari",
    "/Applications/Utilities/Script Editor.app",
    "/bin/ls",
    "/Users/alex/tool",
    "/Users/alex/../../bin/ls",
    "~/Library/LaunchAgents/",
    "C:\\Users\\Alex\\Downloads\\setup.exe",
    "C:\\Users\\Alex\\Downloads\\note.txt:run.exe",
    "C:\\Windows\\System32\\calc.exe",
    "\\\\server\\share\\plan.pdf",
    "setup.exe",
    "install.sh",
    "script.js",
    "osascript",
    "plan.pdf\u202Eexe.txt",
  ])("refuses %s", (target) => {
    expect(open(target)).toBe("unsafe_target");
  });

  it.each([
    "/Applications/1Password.app",
    "/System/Applications/Messages.app",
    "/System/Applications/System Settings.app",
    "/System/Applications/Utilities/Terminal.app",
    "Terminal.app",
    "WhatsApp",
    "https://www.paypal.com/pay",
    "https://ann@www.paypal.com/pay",
  ])("keeps %s off limits", (target) => {
    expect(open(target)).toBe("blocked_app");
  });

  it.each(["/Users/alex/Downloads/page.html", "logo.svg", "/Users/alex/Documents/old.doc"])(
    "asks before opening %s, which can carry a script",
    (target) => {
      expect(open(target)).toBe("needs_confirmation");
    },
  );

  it("launches no program that runs others, and nothing by its path", () => {
    const launch = (app: string) => refusal({ action: "launch_app", app });
    expect(launch("osascript")).toBe("unsafe_target");
    expect(launch("/Users/alex/Downloads/Helper.app")).toBe("unsafe_target");
    expect(launch("System Settings.app")).toBe("blocked_app");
    expect(launch("Run\uFF0FHelper")).toBe("unsafe_target");
    expect(launch("File Explorer")).toBeNull();
  });
});

describe("letters while a menu is open", () => {
  const onNotepad = (
    elements: ReadonlyArray<PlannerElement>,
    more: Partial<PlannerScreen> = {},
  ) => {
    const { address: _address, ...rest } = screen;
    return { ...rest, os: "windows" as const, app: "Notepad", title: "Draft", elements, ...more };
  };
  const item = (name: string) => element(`i-${name}`, "menu_item", name, { parent: "m" });
  const open = (...names: ReadonlyArray<string>) =>
    onNotepad([
      element("w", "window", "Draft", { actions: [] }),
      element("m", "menu", "Context", { actions: [] }),
      ...names.map(item),
    ]);

  it.each(["d", "D", "alt+d", "shift+d", "x"])("holds %s when an item is risky", (keys) => {
    const action = { action: "press_keys", keys } as const;
    expect(refusal(action, open("Copy", "Delete"))).toBe("needs_confirmation");
    expect(refusal(action, open("Copy", "Paste"))).toBeNull();
  });

  it("holds nothing typed in a field while every menu is closed", () => {
    const at = (x: number) => ({ x, y: 0, width: 60, height: 20 });
    const draft = (focused: boolean, expanded?: boolean) =>
      onNotepad([
        element("w", "window", "Draft", { actions: [] }),
        element("m", "menu", "Menu Bar", { actions: [], parent: "w" }),
        ...["Delete", "Share", "Update"].map((name, index) => ({
          ...item(name),
          bounds: at(index * 60),
          ...(expanded === undefined ? {} : { expanded }),
        })),
        element("f", "text_area", "Body", { parent: "w", focused }),
      ]);
    const letter = { action: "press_keys", keys: "d" } as const;
    expect(refusal(letter, draft(true))).toBeNull();
    expect(refusal(letter, draft(true, true))).toBe("needs_confirmation");
    expect(refusal(letter, draft(false))).toBe("needs_confirmation");
    expect(refusal({ action: "press_keys", keys: "alt+d" }, draft(true))).toBe(
      "needs_confirmation",
    );
  });

  it("refuses them when an item leads to a blocked app", () => {
    const action = { action: "press_keys", keys: "t" };
    expect(refusal(action, open("Copy", "Open in Terminal"))).toBe("blocked_app");
  });

  it("leaves shortcuts, Macs and web pages alone", () => {
    expect(refusal({ action: "press_keys", keys: "ctrl+c" }, open("Copy", "Delete"))).toBeNull();
    const mac = { ...open("Copy", "Delete"), os: "macos" as const };
    expect(refusal({ action: "press_keys", keys: "d" }, mac)).toBeNull();
    const web = onNotepad([
      element("w", "window", "Draft", { actions: [] }),
      element("a", "web_area", "Page", { actions: [], parent: "w" }),
      element("m", "menu", "Context", { actions: [], parent: "a" }),
      item("Delete"),
    ]);
    expect(refusal({ action: "press_keys", keys: "d" }, web)).toBeNull();
  });
});

describe("links and buttons that leave for another app", () => {
  const page = element("p", "web_area", "Contacts", { actions: [] });
  const on = (role: string, name: string, rest: Partial<PlannerElement> = {}) => ({
    ...screen,
    elements: [page, element("n1", role, name, { parent: "p", ...rest })],
  });
  const yes = { action: "confirm", ref: "n1", say: "Open it?" };

  it.each([
    ["mailto", "blocked_app", "blocked_app"],
    ["facetime", "blocked_app", "blocked_app"],
    ["msteams", "blocked_app", "blocked_app"],
    ["zoommtg", "needs_confirmation", null],
    ["x-apple.systempreferences", "blocked_app", "blocked_app"],
    ["figma", "needs_confirmation", null],
    ["https", null, null],
    ["javascript", null, null],
    [undefined, null, null],
  ] as const)("judges a link by its scheme: %s", (linkScheme, pressed, confirmed) => {
    const link = (focused: boolean) =>
      on("link", "Get in touch", { focused, ...(linkScheme === undefined ? {} : { linkScheme }) });
    expect(refusal(press("n1"), link(false))).toBe(pressed);
    expect(refusal(yes, link(false))).toBe(confirmed);
    expect(refusal({ action: "press_keys", keys: "enter" }, link(true))).toBe(pressed);
    expect(refusal({ action: "press_keys", keys: "space" }, link(true))).toBe(pressed);
    expect(refusal({ action: "press_keys", keys: "enter" }, link(false))).toBeNull();
  });

  it("takes the yes for an unknown link", () => {
    const link = { ...on("link", "Get in touch", { linkScheme: "figma" }), snapshot: "s1" };
    const approval = { ref: "n1", snapshot: "s1" };
    expect(refusal(press("n1"), link, { approval })).toBeNull();
  });

  it.each(["Open in Slack", "Open Slack", "Continue in the WhatsApp app", "Launch Discord"])(
    "refuses a button in a page: %s",
    (name) => {
      expect(refusal(press("n1"), on("button", name))).toBe("blocked_app");
      expect(refusal(yes, on("button", name))).toBe("blocked_app");
    },
  );

  it.each(["Slack integration", "Open messages", "Slack", "Open in New Tab"])(
    "leaves a page's own alone: %s",
    (name) => {
      expect(refusal(press("n1"), on("button", name))).toBeNull();
    },
  );

  it.each(["Toggle Terminal", "Send via Slack"])("refuses one of an app: %s", (name) => {
    const { address: _address, ...rest } = on("button", name);
    const elements = [element("n1", "button", name)];
    expect(refusal(press("n1"), { ...rest, app: "Notes", elements })).toBe("blocked_app");
  });
});

describe("opening what is selected in Finder", () => {
  const { address: _address, ...rest } = screen;
  const finder = (name: string, more: Partial<PlannerScreen> = {}): PlannerScreen => ({
    ...rest,
    app: "Finder",
    title: "Applications",
    elements: [element("n1", "row", name, { selected: true, actions: ["select"] })],
    ...more,
  });
  it.each(["cmd+o", "cmd+down"])("%s is refused on a blocked app only", (keys) => {
    const open = { action: "press_keys", keys };
    expect(refusal(open, finder("Terminal.app"))).toBe("blocked_app");
    expect(refusal(open, finder("1Password"))).toBe("blocked_app");
    expect(refusal(open, finder("Budget.xlsx"))).toBeNull();
    expect(refusal(open, finder("Terminal.app", { app: "Pages" }))).toBeNull();
    expect(refusal(open, finder("Budget.xlsx", { truncated: true }))).toBe("needs_confirmation");
  });
});

describe("letters that press a button on Windows", () => {
  const { address: _address, ...rest } = screen;
  const on = (
    elements: ReadonlyArray<PlannerElement>,
    more: Partial<PlannerScreen> = {},
  ): PlannerScreen => ({
    ...rest,
    os: "windows",
    app: "Notepad",
    title: "Draft",
    elements,
    ...more,
  });
  const keyed = (ref: string, name: string, accessKey: string) =>
    element(ref, "button", name, { accessKey });
  const box = (yes: string, question = "") =>
    on([
      element("w", "window", "Notepad", { actions: [] }),
      element("q", "text", question, { actions: [], parent: "w" }),
      { ...keyed("y", yes, "Alt+Y"), parent: "w" },
      { ...keyed("n", "No", "Alt+N"), parent: "w", focused: true },
    ]);
  const keys = (pressed: string) => ({ action: "press_keys", keys: pressed });

  it("holds Y on a message box as a press of its button", () => {
    for (const pressed of ["y", "alt+y"]) {
      expect(refusal(keys(pressed), box("Yes, delete"))).toBe("needs_confirmation");
      expect(refusal(keys(pressed), box("Yes", "Delete this file?"))).toBe("needs_confirmation");
      expect(refusal(keys(pressed), box("Yes", "Keep this file?"))).toBeNull();
      expect(refusal(keys(pressed), box("Open Slack"))).toBe("blocked_app");
      expect(refusal(keys(pressed), box("Yes, keep it"))).toBeNull();
    }
    expect(refusal(keys("n"), box("Yes", "Delete this file?"))).toBeNull();
  });

  it.each(["menuMode", "keyTips"])("goes by the letter with %s on", (mode) => {
    const isMenu = mode === "menuMode";
    const tips = [
      ...(isMenu ? [element("m", "menu", "Font", { actions: [] })] : []),
      ...[keyed("b", "Bold", "Alt, H, 1"), keyed("s", "Send", "Alt, H, S")].map((tip) =>
        isMenu ? { ...tip, role: "menu_item", parent: "m" } : tip,
      ),
    ];
    const shown = on(tips, { [mode]: true });
    expect(refusal(keys("1"), shown)).toBeNull();
    expect(refusal(keys("s"), shown)).toBe("needs_confirmation");
    expect(refusal(keys("q"), shown)).toBe("needs_confirmation");
    expect(refusal(keys("1"), { ...shown, truncated: true })).toBe("needs_confirmation");
    const without = isMenu ? "needs_confirmation" : null;
    expect(refusal(keys("q"), on(tips, { [mode]: false }))).toBe(without);
    expect(refusal(keys("q"), on(tips))).toBe(without);
    expect(refusal(keys("s"), on(tips))).toBe("needs_confirmation");
  });

  it("no longer holds a letter for a risky item it does not press", () => {
    const menu = [
      element("m", "menu", "Context", { actions: [] }),
      element("c", "menu_item", "Copy", { parent: "m", accessKey: "C" }),
      element("d", "menu_item", "Delete", { parent: "m", accessKey: "D" }),
    ];
    expect(refusal(keys("c"), on(menu))).toBe("needs_confirmation");
    expect(refusal(keys("c"), on(menu, { menuMode: true }))).toBeNull();
    expect(refusal(keys("d"), on(menu, { menuMode: true }))).toBe("needs_confirmation");
  });
});

describe("what the desktop is left to ask about", () => {
  const check = (action: PlannerAction, on = screen, context: Partial<PlannerCheckContext> = {}) =>
    checkPlannerAction(action, on, { shown: on.elements.map((entry) => entry.ref), ...context });
  const risky: ReadonlyArray<PlannerAction> = [
    { action: "choose_menu", path: ["File", "Move to Trash"] },
    { action: "press_keys", keys: "cmd+Return" },
    { action: "open_target", target: "/Users/alex/Downloads/page.html" },
    { action: "press_element", ref: "e5" },
  ];

  it.each(["html", "htm", "svg", "xml", "doc", "xls", "ppt"])(
    "hands on a file the desktop asks about, and does not accept it: %s",
    (ending) => {
      const action = {
        action: "open_target",
        target: `/Users/alex/Downloads/page.${ending}`,
      } as const;
      expect(check(action)).toEqual({ ok: false, refusal: "needs_confirmation", action });
    },
  );

  it.each([
    { action: "choose_menu", path: ["File", "Move to Trash"] },
    { action: "choose_menu", path: ["Message", "Send"] },
    { action: "choose_menu", path: ["Accounting", "Post Invoices"] },
    { action: "choose_menu", path: ["Message", "Sends Later"] },
    { action: "choose_menu", path: ["Edit", "Buys Credits"] },
    { action: "choose_menu", path: ["File", "Removes Duplicates"] },
    { action: "press_keys", keys: "cmd+Return" },
    { action: "press_element", ref: "e5" },
    { action: "press_element", ref: "e6", how: "select" },
    { action: "open_target", target: "/Users/alex/Documents/A.Regis/" },
    { action: "open_target", target: "/Users/alex/Documents/page.html/" },
  ] satisfies ReadonlyArray<PlannerAction>)(
    "hands on all it holds with its action: %j",
    (action) => {
      expect(check(action)).toEqual({ ok: false, refusal: "needs_confirmation", action });
    },
  );

  it.each(risky)("hands over nothing in a blocked app: %j", (action) => {
    for (const app of ["1Password", "Messages", "Terminal", "System Settings", "Mail"]) {
      const { address: _address, ...rest } = screen;
      const on = { ...rest, app, title: app };
      expect(check(action, on)).toEqual({ ok: false, refusal: "blocked_app" });
    }
    const bank = { ...screen, address: "https://www.bankofamerica.com/", title: "Accounts" };
    expect(check(action, bank)).toEqual({ ok: false, refusal: "blocked_app" });
  });

  it("hands over nothing once another app is in front", () => {
    for (const action of risky.filter((entry) => entry.action !== "open_target")) {
      expect(check(action, screen, { frontApp: "Notes" })).toEqual({
        ok: false,
        refusal: "wrong_app",
      });
    }
  });

  it("takes no yes for a button as one for a menu, a shortcut or a file", () => {
    const seen = { ...screen, snapshot: "s1" };
    const approval = { ref: "e5", snapshot: "s1" };
    const [menu, keys, file] = risky;
    for (const action of [menu!, keys!, file!]) {
      expect(check(action, seen, { approval }).ok).toBe(false);
    }
  });

  it.each([
    { action: "choose_menu", path: ["File", "Share", "Messages"] },
    { action: "choose_menu", path: ["File", "Share", "Mail\u2026"] },
    { action: "open_target", target: "/Users/alex/Desktop/1Password Export.html" },
    { action: "open_target", target: "paypal.html" },
  ] satisfies ReadonlyArray<PlannerAction>)("asks nobody about a blocked app: %j", (action) => {
    expect(check(action)).toEqual({ ok: false, refusal: "blocked_app" });
  });
});

describe("menu items that lead to a blocked app", () => {
  const { address: _address, ...rest } = screen;
  const finder: PlannerScreen = { ...rest, app: "Finder", title: "Downloads", windows: [] };
  /** The path as a chain of menus on the screen, each held by the one before. */
  const shownAs = (path: ReadonlyArray<string>, role = "menu_item", on = finder) => ({
    ...on,
    elements: path.map((name, at) =>
      element(
        `m${at}`,
        at === path.length - 1 ? role : "menu",
        name,
        at === 0 ? {} : { parent: `m${at - 1}` },
      ),
    ),
  });
  const pressLast = (path: ReadonlyArray<string>, role?: string, on?: PlannerScreen) =>
    refusal(press(`m${path.length - 1}`), shownAs(path, role, on));
  const choose = (path: ReadonlyArray<string>) => refusal({ action: "choose_menu", path }, finder);

  it.each([
    [["File", "Open With", "Terminal"]],
    [["Terminal", "New Terminal"]],
    [["Finder", "Services", "New Terminal at Folder"]],
    [["Apple", "System Settings\u2026"]],
    [["Apple", "Settings"]],
    [["Start", "Settings"]],
    [["Start", "Mail"]],
    [["File", "Open With", "Mail"]],
    [["Window", "Messages"]],
    [["Edit", "Passwords\u2026"]],
    [["File", "Share", "Mail Link"]],
    [["File", "Share", "Email This Page"]],
    [["File", "Email as Attachment\u2026"]],
    [["Share", "Send via Slack"]],
    [["Share", "1Password \u2014 Save"]],
    [["File", "Open With", "Warp"]],
    [["File", "Open With", "Warp (default)"]],
    [["Finder", "Services", "New Warp Tab Here"]],
    [["File", "Open in Warp Tab"]],
    [["File", "Open in Command Prompt"]],
    [["View", "Open in Terminal"]],
    [["File", "Open With", "Cursor"]],
    [["File", "Open With", "Visual Studio Code"]],
    [["File", "Open With", "VS Code"]],
    [["File", "Open With", "Xcode (default)"]],
    [["File", "Open in Xcode"]],
    [["File", "Open in Cursor"]],
    [["File", "Edit with Visual Studio Code"]],
    [["Help", "Open System Settings\u2026"]],
    [["Edit", "AutoFill", "Fill from Proton Pass"]],
    [["File", "Add to Wallet"]],
    [["Run", "Run Selection in Active Terminal"]],
    [["File", "Share", "&Mail"]],
    [["File", "Share", "Ma&il"]],
    [["Tools", "Terminal\tCtrl+`"]],
    [["Go", "Open Screen Sharing\u2026"]],
    [["File", "New Email"]],
    [["File", "Share", "E-Mail"]],
    [["File", "Send as E-mail\u2026"]],
    [["Message", "Forward by Email"]],
    [["File", "Open in Screen Sharing"]],
    // An editor's own terminal is one too.
    [["View", "Toggle Terminal"]],
    [["View", "Show Integrated Terminal"]],
    // Cannot be told from the app.
    [["Insert", "Email"]],
    [["View", "Slack Channels"]],
    [["Contact", "Email John"]],
    [["Contact", "E-mail John"]],
    [["Contact", "E&mail John"]],
    [["Help", "Email Us"]],
    [["Help", "E Mail Us"]],
    [["Card", "Mail Card"]],
    [["View", "Show Mail"]],
    [["Tools", "Check Mail"]],
  ])("are refused however they are picked: %j", (path) => {
    expect(choose(path)).toBe("blocked_app");
    expect(pressLast(path)).toBe("blocked_app");
  });

  it.each([
    [["View", "Show Messages"]],
    [["Insert", "Signal Generator"]],
    [["Meeting", "Start Screen Sharing"]],
    [["Card", "Copy Email"]],
    [["Insert", "Email Signature"]],
    [["Insert", "Email Address"]],
    [["Insert", "E-mail Address"]],
    [["Insert", "Email Template"]],
    [["Insert", "E-mail Field"]],
    [["Tools", "Email Settings\u2026"]],
    [["View", "Mail View"]],
    [["Format", "Mail Format"]],
    [["View", "Sort by Email"]],
    [["Tools", "Mail Merge"]],
    [["Tools", "Mail Merge\u2026"]],
    [["Tools", "Mail Merge Wizard\u2026"]],
    [["Tools", "Mail Merge Manager"]],
    [["Tools", "Mail Merge Options"]],
    [["Tools", "Mail &Merge Settings"]],
    [["Window", "Food Bank Gala"]],
    [["View", "Show Mail Folders"]],
    [["Numbers", "Settings\u2026"]],
    [["File", "Page Settings"]],
    [["Numbers", "Services", "Summarize"]],
    [["Edit", "Transform", "Warp"]],
    [["Filter", "Distort", "Wave"]],
    [["Insert", "Phone Number"]],
    [["File", "Open With", "Preview"]],
    [["Edit", "Cursor"]],
    [["Edit", "Go to Cursor"]],
    [["Edit", "Insert at Cursor"]],
    [["View", "Switch to Code View"]],
    [["View", "Code"]],
  ])("leave an ordinary one possible: %j", (path) => {
    expect(choose(path)).toBeNull();
    expect(pressLast(path)).toBeNull();
  });

  it.each(["Terminal", "New Terminal at Folder", "System Settings\u2026", "Mail"])(
    "are refused on their own, as an item and as a menu: %s",
    (name) => {
      for (const role of ["menu_item", "menu"]) expect(pressLast([name], role)).toBe("blocked_app");
      expect(choose([name])).toBe("blocked_app");
    },
  );

  it("are read with the menus they are in, and those only", () => {
    const messages = [
      element("p1", "group", "Messages"),
      element("p2", "menu_item", "Mark as Read", { parent: "p1" }),
    ];
    expect(refusal(press("p2"), { ...finder, elements: messages })).toBeNull();
    // A list that holds itself ends somewhere.
    const loop = [
      element("p1", "menu", "View", { parent: "p2" }),
      element("p2", "menu_item", "Columns", { parent: "p1" }),
    ];
    expect(refusal(press("p2"), { ...finder, elements: loop })).toBeNull();
    // The Start menu is a window of its own.
    expect(pressLast(["Settings"], "menu_item", { ...finder, app: "Start" })).toBe("blocked_app");
  });

  it("are not opened by a yes, by Enter, or by moving the keyboard there", () => {
    const item = element("p1", "menu_item", "Terminal", {
      focused: true,
      actions: ["press", "focus", "scroll_into_view"],
    });
    const on = { ...finder, snapshot: "s1", elements: [item] };
    const approval = { ref: "p1", snapshot: "s1" };
    expect(refusal(press("p1"), on, { approval })).toBe("blocked_app");
    expect(refusal(press("p1", "focus"), on)).toBe("blocked_app");
    expect(refusal(press("p1", "scroll_into_view"), on)).toBeNull();
    expect(refusal({ action: "confirm", ref: "p1", say: "Open it?" }, on)).toBe("blocked_app");
    for (const keys of ["enter", "Return", "kp_enter", "space", "spacebar"]) {
      const got = refusal({ action: "press_keys", keys }, on);
      expect(got).toBe(keys === "spacebar" ? "unsafe_keys" : "blocked_app");
    }
    const inMenu = { ...on, menuMode: true };
    expect(refusal({ action: "press_keys", keys: "escape" }, inMenu)).toBeNull();
  });
});

describe("a mail merge", () => {
  const { address: _address, ...rest } = screen;
  const word: PlannerScreen = { ...rest, app: "Microsoft Word", title: "Letter", windows: [] };

  it.each(["Start Mail Merge", "Run Mail Merge", "Finish Mail Merge", "Mail Merge to Printer"])(
    "waits for a yes once it does something: %s",
    (name) => {
      expect(refusal({ action: "choose_menu", path: ["Tools", name] }, word)).toBe(
        "needs_confirmation",
      );
      for (const role of ["menu_item", "button"]) {
        const on = { ...word, elements: [element("b1", role, name)] };
        expect(refusal(press("b1"), on)).toBe("needs_confirmation");
        expect(refusal({ action: "confirm", ref: "b1", say: "Merge them?" }, on)).toBeNull();
      }
    },
  );
});

describe("elements named like a blocked app", () => {
  const { address: _address, ...rest } = screen;
  const on = (
    app: string,
    named: PlannerElement,
    holders: ReadonlyArray<PlannerElement> = [],
  ): PlannerScreen => ({
    ...rest,
    app,
    title: "Work",
    windows: [],
    elements: [...holders, holders.length === 0 ? named : { ...named, parent: "h1" }],
  });
  const verdicts = (where: PlannerScreen) => [
    refusal(press("n1"), where),
    refusal({ action: "confirm", ref: "n1", say: "This one?" }, where),
  ];
  const refused = ["blocked_app", "blocked_app"];
  const possible = [null, null];
  const holder = (role: string, name: string) => [element("h1", role, name)];
  const page = holder("web_area", "Portal");

  it.each([
    ["Finder", "row", "Terminal", holder("window", "Applications")],
    ["Finder", "row", "Terminal.app", []],
    ["Finder", "cell", "1Password 8.app", []],
    ["Finder", "list_item", "System Settings.app", []],
    ["Windows Explorer", "list_item", "Windows PowerShell.lnk", []],
    ["File Explorer", "row", "cmd.exe", []],
    ["Dock", "button", "Mail", []],
    ["Dock", "button", "Settings", []],
    ["Dock", "button", "Bank of America", []],
    ["Numbers", "button", "Messages", holder("list", "Dock")],
    ["Start", "button", "Phone", []],
    ["Windows Explorer", "button", "Microsoft Teams - 1 running window", []],
    [
      "Windows Explorer",
      "button",
      "Inbox - Outlook - 2 running windows",
      holder("toolbar", "Taskbar"),
    ],
    ["Windows Explorer", "button", "Slack pinned", holder("toolbar", "Taskbar")],
    ["Preview", "button", "Mail", holder("group", "Share")],
    ["Preview", "button", "Messages", holder("window", "Share")],
    ["Preview", "button", "E-Mail", []],
    ["Notes", "link", "WhatsApp", []],
    ["Notes", "button", "S\u200black", []],
    ["Notes", "text", "Microsoft Outlook", []],
    // "Settings", "Phone", "Services" and "Warp" count only where apps are listed.
    ["Raycast", "list_item", "Settings", []],
    ["Alfred", "row", "Phone", []],
    ["Alfred 5", "row", "Warp", []],
    ["LaunchBar", "row", "Settings", []],
    ["PowerToys Run", "list_item", "Settings", []],
    ["PowerToys.PowerLauncher.exe", "list_item", "Phone", []],
    ["Flow Launcher", "list_item", "Services", []],
    ["Flow.Launcher.exe", "list_item", "Settings", []],
    ["explorer.exe", "list_item", "Settings.exe", []],
    ["SearchHost.exe", "list_item", "Services", []],
    ["StartMenuExperienceHost.exe", "button", "Phone", []],
    ["Windows Shell Experience Host", "button", "Settings", []],
    ["Dock.exe", "button", "Bank of America", []],
    ["Notepad", "button", "Warp", holder("list", "Taskbar.exe")],
    ["File Explorer", "row", "Terminal - Shortcut", []],
    ["File Explorer", "row", "cmd.exe - Shortcut (2)", []],
    ["File Explorer", "row", "Slack - Shortcut.lnk", []],
    ["Start", "button", "Bank of America - Shortcut", []],
    ["Windows Explorer", "button", "Mail - 3 unread", holder("toolbar", "Taskbar")],
    ["Windows Explorer", "button", "Settings - Display", holder("toolbar", "Taskbar")],
    ["Taskbar", "button", "Outlook - Inbox - 1 running window pinned", []],
    ["Taskbar", "button", "Bank of America - 3 unread - 1 running window", []],
    // An app that is a page itself is no browser.
    ["Notion", "button", "Slack", holder("web_area", "Notion")],
  ] as const)("are refused in %s, as a %s: %s", (app, role, name, holders) => {
    expect(verdicts(on(app, element("n1", role, name), holders))).toEqual(refused);
  });

  it.each([
    ["Notepad", "button", "Settings", []],
    ["Photoshop", "button", "Warp", []],
    ["Numbers", "button", "Phone", []],
    ["Finder", "row", "Mail List.docx", []],
    ["Finder", "row", "Signal Plan.pdf", []],
    ["Finder", "row", "Food Bank Gala", []],
    ["Finder", "row", "Bank", []],
    ["File Explorer", "list_item", "Email", []],
    ["Numbers", "cell", "Stripe", []],
    ["Numbers", "tab", "Teams", []],
    [
      "Windows Explorer",
      "button",
      "Food Bank Gala - Word - 1 running window",
      holder("toolbar", "Taskbar"),
    ],
    ["Dock", "button", "Numbers", []],
    ["Raycast", "list_item", "Signal Plan.pdf", []],
    ["Flow Launcher", "list_item", "Word", []],
    ["explorer.exe", "list_item", "Numbers.exe", []],
    ["File Explorer", "row", "Word - Shortcut", []],
    ["File Explorer", "row", "Mail - Budget.xlsx", []],
    ["Windows Explorer", "button", "Calendar - 3 unread", holder("toolbar", "Taskbar")],
    ["Preview", "button", "Notes", holder("group", "Share")],
    ["Notes", "button", "Show Messages", []],
  ] as const)("are left alone in %s, as a %s: %s", (app, role, name, holders) => {
    expect(verdicts(on(app, element("n1", role, name), holders))).toEqual(possible);
  });

  it("are the site's own in a web page, and not in the browser around it", () => {
    for (const app of ["Safari", "Google Chrome"]) {
      for (const [role, name] of [
        ["link", "Messages"],
        ["tab", "Mail"],
        ["button", "Settings"],
        ["heading", "Slack"],
      ] as const) {
        const named = element("n1", role, name);
        expect(verdicts(on(app, named, page))).toEqual(possible);
        const deeper = [
          element("h2", "web_area", "Portal"),
          element("h1", "group", "Share", { parent: "h2" }),
        ];
        expect(verdicts(on(app, named, deeper))).toEqual(possible);
      }
      const around = on(app, element("n1", "button", "Gmail"));
      expect(verdicts({ ...around, elements: [...page, ...around.elements] })).toEqual(refused);
    }
    // An address says it is a browser as well.
    const portal = on("Portal", element("n1", "link", "Messages"), page);
    expect(verdicts(portal)).toEqual(refused);
    expect(verdicts({ ...portal, address: "https://crm.example/" })).toEqual(possible);
  });

  it("are asked about, if a browser does not show its page, and refused where apps are listed", () => {
    const link = element("n1", "link", "Messages");
    const asked = ["needs_confirmation", null];
    expect(verdicts(on("Safari", link))).toEqual(asked);
    expect(verdicts({ ...on("Google Chrome", link), os: "windows" })).toEqual(asked);
    expect(verdicts(on("Safari", { ...link, name: "Next" }))).toEqual(possible);
    const lost = on("Safari", { ...link, parent: "gone" });
    expect(verdicts({ ...lost, elements: [...page, ...lost.elements] })).toEqual(asked);
    expect(verdicts(on("Safari", link, holder("group", "Share")))).toEqual(refused);
  });

  it("are not opened by a yes, by Enter, or by moving the keyboard there", () => {
    const row = element("n1", "row", "Terminal.app", {
      focused: true,
      actions: ["select", "focus", "scroll_into_view"],
    });
    const finder = { ...on("Finder", row), snapshot: "s1" };
    const approval = { ref: "n1", snapshot: "s1" };
    expect(refusal(press("n1"), finder, { approval })).toBe("blocked_app");
    expect(refusal(press("n1", "focus"), finder)).toBe("blocked_app");
    expect(refusal(press("n1", "scroll_into_view"), finder)).toBeNull();
    const enter = { action: "press_keys", keys: "enter" };
    expect(refusal(enter, finder)).toBe("blocked_app");
    const selected = { ...row, focused: false, selected: true };
    expect(refusal(enter, on("Finder", selected))).toBe("blocked_app");
    const file = element("n1", "text_field", "", { value: "Terminal.app", focused: true });
    expect(verdicts(on("Finder", file))).toEqual(refused);
  });

  it("do not stop the keys of a form or of a list beside them", () => {
    const enter = { action: "press_keys", keys: "space" };
    const field = element("n1", "text_field", "Email", {
      focused: true,
      actions: ["focus", "set_text"],
    });
    const form = on("Contacts", field);
    expect(refusal(enter, form)).toBeNull();
    expect(refusal({ action: "set_element_text", ref: "n1", text: "a" }, form)).toBeNull();
    const shown = element("n1", "button", "Messages", { selected: true });
    expect(refusal(enter, on("Notes", shown))).toBeNull();
    expect(refusal(enter, on("Notes", { ...shown, focused: true }))).toBe("blocked_app");
  });
});

it("lets a terminal be opened where the owner allowed terminals, and nothing else", () => {
  const toggle = element("r1", "button", "Toggle Terminal", { focused: true });
  const slack = element("r2", "button", "Open in Slack");
  const { address: _address, ...rest } = screen;
  const notes = { ...rest, app: "Notes", elements: [toggle, slack] };
  const terminal = { action: "choose_menu", path: ["View", "Toggle Terminal"] };
  const enter = { action: "press_keys", keys: "enter" };
  for (const action of [press("r1"), terminal, enter]) {
    expect(refusal(action, notes)).toBe("blocked_app");
    expect(refusal(action, notes, { allowTerminals: true })).toBeNull();
  }
  expect(refusal(press("r2"), notes, { allowTerminals: true })).toBe("blocked_app");
});

describe("terminals known by their whole name", () => {
  // The desktop's list of terminals, as each is called on the screen or on the disk.
  const terminals = (
    "Warp,Warp Preview,kitty,Hyper,Tabby,Alacritty,WezTerm,Ghostty,iTerm2,Terminal,Windows Terminal,wt.exe," +
    "conhost.exe,openconsole.exe,wsl.exe,bash.exe,sh.exe,zsh.exe,fish.exe,nu.exe,mintty.exe,PuTTY,plink.exe," +
    "Git Bash,git-cmd.exe,Cmder,ConEmu,ConEmu64.exe,MobaXterm,SecureCRT,Ubuntu,Ubuntu 24.04 LTS,Debian," +
    "Kali Linux,Rio,Wave,Termius"
  ).split(",");

  it.each(terminals)("never opens, reads or switches to %s", (app) => {
    const shell = { ...screen, app, title: "alex", windows: [{ windowId: "w9", app, title: "" }] };
    const { address: _address, ...onTop } = shell;
    expect(refusal({ action: "launch_app", app })).toBe("blocked_app");
    expect(answerWithoutModel(onTop)?.action).toBe("ask");
    expect(refusal({ action: "list_elements" }, onTop)).toBe("blocked_app");
    expect(
      refusal({ action: "focus_window", windowId: "w9" }, { ...screen, windows: shell.windows }),
    ).toBe("blocked_app");
  });

  it.each(["Orion", "Dia", "ChatGPT Atlas", "Comet", "DuckDuckGo", "Zen"])(
    "goes by the title in %s, as in Safari",
    (app) => {
      const { address: _address, ...rest } = screen;
      for (const title of ["Inbox (3) - Gmail", "Wise"]) {
        for (const browser of ["Safari", app]) {
          const on = { ...rest, app: browser, title };
          expect(refusal({ action: "list_elements" }, on), browser).toBe("blocked_app");
          const windows = [{ windowId: "w9", app: browser, title }];
          expect(
            refusal({ action: "focus_window", windowId: "w9" }, { ...screen, windows }),
            browser,
          ).toBe("blocked_app");
        }
      }
      expect(refusal({ action: "list_elements" }, { ...rest, app, title: "Recipes" })).toBeNull();
    },
  );

  it("does not take an ordinary word for a terminal", () => {
    expect(refusal({ action: "open_target", target: "https://example.com/warp" })).toBeNull();
    expect(refusal({ action: "open_target", target: "~/Pictures/Fish/" })).toBeNull();
    expect(refusal({ action: "launch_app", app: "Wave Editor" })).toBeNull();
  });
});

describe("an approval", () => {
  const elements = [element("r1", "button", "Send")];
  const check = (approved: unknown, shown: string | undefined) => {
    const { snapshot: _snapshot, ...rest } = screen;
    const on = { ...rest, elements, ...(shown === undefined ? {} : { snapshot: shown }) };
    return checkPlannerAction(JSON.stringify(press("r1")), on, {
      shown: ["r1"],
      approval: { ref: "r1", snapshot: approved } as PlannerApproval,
    });
  };

  it("counts only when both sides name the same snapshot", () => {
    expect(check("s1", "s1").ok).toBe(true);
    for (const [approved, shown] of [
      [undefined, undefined],
      ["", ""],
      [" ", " "],
      ["s1", undefined],
      [undefined, "s1"],
      ["s1", "s2"],
    ] as const) {
      expect(check(approved, shown)).toMatchObject({ ok: false, refusal: "needs_confirmation" });
    }
  });
});
