import { describe, expect, it } from "vite-plus/test";

import {
  blockedCategoryOfMenu,
  isBrowserName,
  pressedByLetters,
  strictestWay,
  type WayElement,
  wayOfClick,
  wayOfElement,
  wayOfEnter,
  wayOfOpening,
  type WayScreen,
} from "./waysToBlockedApps.ts";

const element = (role: string, name: string, more: Partial<WayElement> = {}): WayElement => ({
  ref: `${role} ${name}`,
  role,
  name,
  focused: false,
  bounds: { x: 0, y: 0, width: 60, height: 20 },
  actions: ["press"],
  ...more,
});
const web = element("web_area", "Page", { ref: "page", actions: [] });
const screenOf = (
  app: string,
  elements: ReadonlyArray<WayElement>,
  more: Partial<WayScreen> = {},
): WayScreen => ({ app, isWindows: false, truncated: false, elements, ...more });

/** Where one element leads, alone in an app or in a page. */
const way = (app: string, role: string, name: string, more: Partial<WayElement> = {}) => {
  const one = element(role, name, more);
  return wayOfElement(one, screenOf(app, [one]));
};
const inPage = (role: string, name: string, more: Partial<WayElement> = {}) => {
  const one = element(role, name, { parent: "page", ...more });
  return wayOfElement(one, screenOf("Safari", [web, one]));
};

describe("links that leave the browser", () => {
  it.each([
    ["mailto", "mail"],
    ["sms", "messaging"],
    ["tel", "messaging"],
    ["facetime", "messaging"],
    ["imessage", "messaging"],
    ["slack", "messaging"],
    ["msteams", "messaging"],
    ["whatsapp", "messaging"],
    ["tg", "messaging"],
    ["discord", "messaging"],
    ["zoomphonecall", "messaging"],
    ["webexteams", "messaging"],
    ["zoommtg", "unclear"],
    ["zoomus", "unclear"],
    ["wbx", "unclear"],
    ["gotomeeting", "unclear"],
    ["x-apple.systempreferences", "system"],
    ["ms-settings", "system"],
    ["onepassword", "passwords"],
    ["ssh", "terminal"],
    ["figma", "unclear"],
    ["magnet", "unclear"],
  ])("%s: leads to %s", (linkScheme, leads) => {
    expect(inPage("link", "Get in touch", { linkScheme })).toBe(leads);
  });

  it.each(["http", "https", "file", "about", "blob", "data", "javascript"])(
    "%s: stays there",
    (linkScheme) => {
      expect(inPage("link", "Get in touch", { linkScheme })).toBeNull();
    },
  );

  it("says nothing for a link nobody could read, and counts what is inside one", () => {
    expect(inPage("link", "Get in touch")).toBeNull();
    const link = element("link", "", { ref: "a", parent: "page", linkScheme: "mailto" });
    const words = element("text", "Write to us", { parent: "a", actions: [] });
    const screen = screenOf("Safari", [web, link, words]);
    expect(wayOfElement(words, screen)).toBe("mail");
    expect(wayOfClick(words, screen)).toBe("mail");
  });

  it("holds Enter on a focused one, and not beside it", () => {
    const link = element("link", "Write to us", { parent: "page", linkScheme: "mailto" });
    const enter = (focused: boolean) => wayOfEnter(screenOf("Safari", [web, { ...link, focused }]));
    expect(enter(true)).toBe("mail");
    expect(enter(false)).toBeNull();
  });
});

describe("buttons that say they open a blocked app", () => {
  it.each([
    ["Open in Slack", "messaging"],
    ["Open Slack", "messaging"],
    ["Continue in the WhatsApp app", "messaging"],
    ["Open in 1Password", "passwords"],
    ["Launch Discord", "messaging"],
    ["Open Slack to continue", "messaging"],
    ["Open in Slack (opens in a new tab)", "messaging"],
    ["Chat with us on WhatsApp", "messaging"],
    ["Open in Mail", "mail"],
    ["Open in VS Code", "terminal"],
    // May be the site's own part, so the owner says.
    ["Open in Messages", "unclear"],
  ])("in a page: %s", (name, leads) => {
    expect(inPage("button", name)).toBe(leads);
    expect(inPage("link", name)).toBe(leads);
  });

  it.each([
    "Launch Zoom",
    "Slack integration",
    "Slack",
    "Open messages",
    "Messages",
    "Settings",
    "Terminal",
    "Open terminal settings",
    "Connect Slack",
    "Sign in with Slack",
    "Manage WhatsApp notifications",
    "Open in New Tab",
    "Open Control Panel",
    "Send by Mail",
    "Email",
  ])("leaves a page's own alone: %s", (name) => {
    expect(inPage("button", name)).toBeNull();
  });

  it("reads only what can be pressed", () => {
    expect(inPage("heading", "Open in Slack")).toBeNull();
    expect(inPage("text", "Open in Slack", { actions: [] })).toBeNull();
  });
});

describe("names that say more than the app's", () => {
  it.each([
    ["Notes", "Toggle Terminal", "terminal"],
    ["Notes", "New Terminal", "terminal"],
    ["Notes", "Terminal (Ctrl+`)", "terminal"],
    ["Notes", "Send via Slack", "messaging"],
    ["Notes", "Share with WhatsApp", "messaging"],
    ["Notes", "Open in Outlook", "mail"],
  ])("in %s: %s", (app, name, leads) => {
    expect(way(app, "button", name)).toBe(leads);
  });

  it("goes further on a share sheet", () => {
    const sheet = element("group", "Share", { ref: "sheet", actions: [] });
    const on = (name: string) => {
      const one = element("button", name, { parent: "sheet" });
      return wayOfElement(one, screenOf("Preview", [sheet, one]));
    };
    expect(on("Send via Slack")).toBe("messaging");
    expect(on("Mail to Self")).toBe("mail");
    expect(on("Notes")).toBeNull();
    expect(on("Copy Link")).toBeNull();
  });

  it.each(["Settings", "Services", "Phone", "Warp", "Wave", "Show Messages", "Terminal Velocity"])(
    "leaves an app's own alone: %s",
    (name) => {
      expect(way("Keynote", "button", name)).toBeNull();
    },
  );

  it("lets a terminal be opened where the owner allowed terminals, and nothing else", () => {
    const on = (name: string) => {
      const one = element("button", name);
      return wayOfElement(one, screenOf("Notes", [one], { allowTerminals: true }));
    };
    expect(on("Toggle Terminal")).toBeNull();
    expect(on("Open in Slack")).toBe("messaging");
  });

  it("counts a menu item by its path", () => {
    expect(blockedCategoryOfMenu(["Open With", "Terminal"], "Notes")).toBe("terminal");
    expect(blockedCategoryOfMenu(["File", "Share", "Mail"], "Notes")).toBe("mail");
    expect(blockedCategoryOfMenu(["Tools", "Mail Merge"], "Word")).toBeNull();
    expect(blockedCategoryOfMenu(["Numbers", "Settings"], "Numbers")).toBeNull();
  });
});

describe("a browser whose page is not on the list", () => {
  const link = element("link", "Messages");
  it("asks about a name that would be refused outside the page", () => {
    expect(wayOfElement(link, screenOf("Safari", [link]))).toBe("unclear");
    expect(wayOfElement(link, screenOf("Google Chrome", [link], { isWindows: true }))).toBe(
      "unclear",
    );
    const lost = { ...link, parent: "gone" };
    expect(wayOfElement(lost, screenOf("Safari", [web, lost]))).toBe("unclear");
    const next = element("link", "Next");
    expect(wayOfElement(next, screenOf("Safari", [next]))).toBeNull();
  });

  it("asks when nothing holds it in a window that is listed", () => {
    const window = element("window", "Work", { ref: "w", actions: [] });
    const page = { ...web, parent: "w" };
    const loose = screenOf("Google Chrome", [window, page, link], { isWindows: true });
    expect(wayOfElement(link, loose)).toBe("unclear");
    const held = { ...link, parent: "w" };
    expect(wayOfElement(held, { ...loose, elements: [window, page, held] })).toBe("messaging");
    const own = { ...link, parent: "page" };
    expect(wayOfElement(own, { ...loose, elements: [window, page, own] })).toBeNull();
  });
});

describe("rows, cells, list items and tabs", () => {
  const words = ["Email", "Bank", "Stripe", "Teams", "Messages", "Wallet", "Slack", "Terminal"];
  const roles = ["cell", "row", "list_item", "tab"];
  const inside = (app: string, role: string, name: string, more: Partial<WayScreen> = {}) => {
    const row = element(role, name, { ref: "r" });
    const text = element("text", name, { ref: "t", parent: "r" });
    const screen = screenOf(app, [row, text], more);
    return [wayOfElement(row, screen), wayOfElement(text, screen)];
  };

  it.each(["Numbers", "Notes"])("may have any name in %s", (app) => {
    for (const role of roles) {
      for (const name of words) expect(inside(app, role, name), name).toEqual([null, null]);
    }
  });

  it("are apps where apps are listed", () => {
    for (const app of ["Spotlight", "Raycast", "SearchHost.exe", "Start"]) {
      expect(inside(app, "list_item", "Slack"), app).toEqual(["messaging", "messaging"]);
    }
    const dock = element("list", "Dock", { ref: "dock" });
    const one = element("list_item", "Mail", { parent: "dock" });
    expect(wayOfElement(one, screenOf("Finder", [dock, one]))).toBe("mail");
  });

  it.each([
    ["Finder", "Slack.app", {}],
    ["File Explorer", "slack.exe", {}],
    ["File Explorer", "Slack.lnk", {}],
    ["Finder", "Slack", { title: "Applications" }],
    ["File Explorer", "Slack", { title: "Applications - File Explorer" }],
  ])("are an app among files in %s: %s %j", (app, name, more) => {
    expect(inside(app, "row", name, more)).toEqual(["messaging", "messaging"]);
  });

  it("are an app by what the row says of its kind", () => {
    const of = (kind: string) => {
      const row = element("row", "Slack", { ref: "r" });
      const cell = element("cell", kind, { ref: "k", parent: "r" });
      return wayOfElement(row, screenOf("File Explorer", [row, cell], { isWindows: true }));
    };
    expect(of("Application")).toBe("messaging");
    expect(of("Shortcut")).toBe("messaging");
    expect(of("File folder")).toBeNull();
  });

  it("do not free a button in one, or a button of the app", () => {
    const row = element("row", "Budget", { ref: "r" });
    const button = element("button", "Open in Slack", { parent: "r" });
    expect(wayOfElement(button, screenOf("Numbers", [row, button]))).toBe("messaging");
    expect(way("Finder", "button", "Mail")).toBe("mail");
    // On the taskbar.
    expect(way("Windows Explorer", "button", "Settings")).toBe("system");
  });
});

describe.each(["Finder", "File Explorer", "explorer.exe"])("a file in %s", (app) => {
  const chosen = { focused: true, selected: true };
  /** Where a plain click, Enter, Space, the keys that open and a double click lead. */
  const presses = (elements: ReadonlyArray<WayElement>) => {
    const [row] = elements;
    const screen = screenOf(app, elements);
    return [
      wayOfClick(row!, screen),
      wayOfEnter(screen, false),
      wayOfEnter(screen),
      wayOfOpening(screen),
      wayOfClick(row!, screen, true),
    ];
  };
  const row = (name: string, kind?: string, role = "row") => [
    element(role, name, { ref: "r", ...chosen }),
    ...(kind === undefined ? [] : [element("cell", kind, { ref: "k", parent: "r" })]),
  ];
  const apps: ReadonlyArray<readonly [string, string]> = [
    ["Terminal", "terminal"],
    ["Windows Terminal", "terminal"],
    ["Slack", "messaging"],
    ["Microsoft Teams", "messaging"],
    ["1Password", "passwords"],
    ["Keychain Access", "passwords"],
    ["Outlook", "mail"],
    ["System Settings", "system"],
  ];
  const everyday =
    "Bank|Email|Teams|Stripe|Mail|Messages|Wallet|Signal|Settings|Phone|Ubuntu|Bank App|Services 2025".split(
      "|",
    );

  it.each(apps)("is an app when it can be nothing else: %s", (name, category) => {
    for (const role of ["row", "cell", "list_item", "image"]) {
      expect(presses(row(name, undefined, role)), role).toEqual(Array(5).fill(category));
    }
    expect(presses(row(name, "Yesterday"))).toEqual(Array(5).fill(category));
  });

  it.each(everyday)("may be a folder or an app, so only opening it asks: %s", (name) => {
    const answer = [null, null, "unclear", "unclear", "unclear"];
    for (const role of ["row", "list_item", "image"]) {
      expect(presses(row(name, undefined, role)), role).toEqual(answer);
    }
    expect(presses(row(name, "Yesterday"))).toEqual(answer);
  });

  it.each([
    "Folder",
    "File folder",
    "Type: File folder",
    "PDF document",
    "Text Document",
    "PNG File",
  ])("is none when its kind is %s", (kind) => {
    for (const name of [...everyday, ...apps.map(([app]) => app)]) {
      expect(presses(row(name, kind)), name).toEqual(Array(5).fill(null));
    }
  });

  it.each(["Application", "Shortcut", "Alias"])("is one when its kind is %s", (kind) => {
    expect(presses(row("Bank", kind))).toEqual(Array(5).fill("banking"));
  });

  it("is judged with its row when it was read again", () => {
    const [file, kind] = row("Slack", "Folder");
    const screen = screenOf(app, [file!, kind!]);
    expect(wayOfElement({ ...file! }, screen, true)).toBeNull();
    expect(wayOfElement({ ...file! }, screenOf(app, [file!]), true)).toBe("messaging");
  });

  it("is not freed by what its picture is called", () => {
    const icon = element("image", "Slack image", { ref: "i", parent: "r" });
    expect(presses([...row("Slack"), icon])).toEqual(Array(5).fill("messaging"));
  });

  it("is not freed by a kind that runs", () => {
    for (const kind of ["Windows Batch File", "Unix Executable File", "EXE File"]) {
      expect(presses(row("Slack", kind)), kind).toEqual(Array(5).fill("messaging"));
    }
  });

  it("opens with a double click anywhere on its row", () => {
    const parts = [...row("Bank", "Yesterday"), element("image", "", { ref: "i", parent: "r" })];
    const screen = screenOf(app, parts);
    for (const part of parts) {
      expect(wayOfClick(part, screen), part.ref).toBeNull();
      expect(wayOfClick(part, screen, true), part.ref).toBe("unclear");
    }
  });

  it("is not the folder chosen at the side, or one being named", () => {
    const list = (ref: string) => element("list", "", { ref, actions: [] });
    const budget = element("row", "Budget", { ref: "b", parent: "files", ...chosen });
    for (const name of ["Slack", "Bank"]) {
      const side = element("row", name, { ref: "s", parent: "side", selected: true });
      const screen = screenOf(app, [list("side"), side, list("files"), budget]);
      expect([wayOfEnter(screen), wayOfOpening(screen)], name).toEqual([null, null]);
      const both = { ...side, parent: "files" };
      const more = screenOf(app, [list("files"), both, budget]);
      expect(wayOfOpening(more), name).toBe(name === "Slack" ? "messaging" : "unclear");
    }
    const naming = [
      element("row", "", { ref: "r", selected: true }),
      element("text_field", "", { parent: "r", value: "Bank", focused: true }),
    ];
    expect(wayOfEnter(screenOf(app, naming))).toBeNull();
  });

  it("is not a tab, which is a folder that is open", () => {
    const tab = element("tab", "Slack");
    expect(wayOfElement(tab, screenOf(app, [tab]))).toBeNull();
  });
});

it("knows a browser by its name", () => {
  for (const app of ["Safari", "Microsoft Edge", "Orion", "Dia", "ChatGPT Atlas", "Comet", "Zen"]) {
    expect(isBrowserName(app), app).toBe(true);
  }
  for (const app of ["Comet Notes", "Pages", "Zen Timer"]) expect(isBrowserName(app)).toBe(false);
});

it.each(["Orion", "Dia", "ChatGPT Atlas", "Comet", "DuckDuckGo", "Zen", "Zen Browser"])(
  "takes a name in a page of %s for the site's own",
  (app) => {
    const link = element("link", "Messages", { parent: "page" });
    expect(wayOfElement(link, screenOf(app, [web, link]))).toBeNull();
    expect(wayOfElement(link, screenOf(`${app} Notes`, [web, link]))).toBe("messaging");
  },
);

describe("opening the selected file", () => {
  const row = (name: string, more: Partial<WayElement> = {}) =>
    element("row", name, { selected: true, ...more });
  it("leads to the app it is", () => {
    expect(wayOfOpening(screenOf("Finder", [row("Terminal.app")]))).toBe("terminal");
    expect(wayOfOpening(screenOf("Finder", [row("Budget.xlsx")]))).toBeNull();
    expect(
      wayOfOpening(screenOf("Finder", [row("Terminal", { selected: false }), row("Budget.xlsx")])),
    ).toBeNull();
  });

  it("reads a name that is in a part of the row", () => {
    const parts = [
      row("", { ref: "r" }),
      element("text_field", "", { parent: "r", value: "Slack.app" }),
    ];
    expect(wayOfOpening(screenOf("Finder", parts))).toBe("messaging");
  });

  it("asks when the list was cut short and shows nothing with the keyboard", () => {
    const side = row("Documents", { ref: "side" });
    const cut = { truncated: true };
    expect(wayOfOpening(screenOf("Finder", [side], cut))).toBe("unclear");
    expect(wayOfOpening(screenOf("Finder", [{ ...side, focused: true }], cut))).toBeNull();
  });
});

describe("letters on Windows", () => {
  const press = (
    keys: string,
    elements: ReadonlyArray<WayElement>,
    more: Partial<WayScreen> & { readonly alt?: boolean; readonly isTyping?: boolean } = {},
  ) => {
    const { alt = false, isTyping = false, ...rest } = more;
    const screen = screenOf("Notepad", elements, { isWindows: true, ...rest });
    const found = pressedByLetters({ letters: [...keys], alt }, screen, isTyping);
    return { ...found, pressed: found.pressed.map(({ name }) => name) };
  };
  const yes = element("button", "Yes", { ref: "y", accessKey: "Alt+Y" });
  const no = element("button", "No", { ref: "n", accessKey: "Alt+N" });
  const tip = (name: string, accessKey: string) =>
    element("button", name, { ref: name, accessKey });

  it("press the button of a message box", () => {
    expect(press("y", [yes, no]).pressed).toEqual(["Yes"]);
    expect(press("Y", [yes, no], { alt: true }).pressed).toEqual(["Yes"]);
    expect(press("x", [yes, no])).toMatchObject({ pressed: [], isUnclear: false });
  });

  it("are text in a field or a page, and still a press with Alt", () => {
    const field = element("text_area", "Body", { ref: "f", focused: true });
    expect(press("y", [yes, field], { isTyping: true }).pressed).toEqual([]);
    expect(press("y", [yes, field], { isTyping: true, alt: true }).pressed).toEqual(["Yes"]);
    expect(press("y", [yes], { address: "https://example.com/" }).pressed).toEqual([]);
  });

  const menu = element("menu", "Context", { ref: "m", actions: [] });
  const item = (name: string, accessKey?: string): WayElement =>
    element("menu_item", name, { ref: name, parent: "m", accessKey });

  it.each(["menuMode", "keyTips"])("press what has the letter with %s on", (mode) => {
    const on = { [mode]: true };
    const keys = [
      ["Bold", "Alt, H, 1"],
      ["Send", "Alt, H, S"],
      ["Font", "Alt, H, FS"],
    ] as const;
    const tips =
      mode === "keyTips"
        ? keys.map(([name, key]) => tip(name, key))
        : [menu, ...keys.map(([name, key]) => item(name, key))];
    expect(press("1", tips, on)).toMatchObject({ pressed: ["Bold"], isUnclear: false });
    expect(press("s", tips, on)).toMatchObject({ pressed: ["Send", "Font"], isUnclear: false });
    // The first of two letters only leaves fewer.
    expect(press("f", tips, on)).toMatchObject({ pressed: [], isUnclear: false });
    expect(press("q", tips, on).isUnclear).toBe(true);
    expect(press("1s", tips, on).isUnclear).toBe(true);
    expect(press("1", tips, { ...on, truncated: true }).isUnclear).toBe(true);
  });

  it("go to the open menu, and to an item without a letter by its name", () => {
    const on = { menuMode: true };
    const details = tip("Details", "Alt+D");
    expect(press("d", [details, menu, item("Delete"), item("Copy")], on)).toMatchObject({
      pressed: ["Delete"],
      isUnclear: true,
    });
    expect(press("d", [details, menu, item("Delete"), item("Debug", "D")], on)).toMatchObject({
      pressed: ["Delete", "Debug"],
      isUnclear: false,
    });
    // No menu is listed, so what the button's letter would do is not known.
    expect(press("d", [details], on).isUnclear).toBe(true);
    expect(press("d", [details], { ...on, keyTips: true }).isUnclear).toBe(false);
  });

  it("may be the last key of a tip, unless none are showing", () => {
    const tips = [tip("Open Slack", "Alt, H, O"), tip("Font", "Alt, H, FS")];
    const field = element("text_area", "Body", { ref: "f", focused: true });
    const names = (...found: Parameters<typeof press>) =>
      press(...found).possible.map(({ name }) => name);
    expect(names("o", tips)).toEqual(["Open Slack"]);
    expect(names("s", tips)).toEqual(["Font"]);
    expect(names("x", tips)).toEqual([]);
    expect(names("o", tips, { keyTips: false })).toEqual([]);
    expect(names("o", [...tips, field], { isTyping: true })).toEqual([]);
    expect(names("hello", tips)).toEqual([]);
  });

  it("of a word are text, whatever buttons have them", () => {
    const area = element("group", "Document", { ref: "g", focused: true, actions: [] });
    for (const elements of [
      [yes, no],
      [area, yes, no],
    ]) {
      expect(press("any", elements)).toEqual({ pressed: [], possible: [], isUnclear: false });
      expect(press("ny", elements, { alt: true }).pressed).toEqual(["Yes", "No"]);
    }
  });

  it("mean nothing of this on a Mac", () => {
    expect(press("y", [yes], { isWindows: false, menuMode: true })).toEqual({
      pressed: [],
      possible: [],
      isUnclear: false,
    });
  });
});

it("takes a blocked app over a doubt, and a doubt over nothing", () => {
  expect(strictestWay([null, "unclear", "mail"])).toBe("mail");
  expect(strictestWay([null, "unclear"])).toBe("unclear");
  expect(strictestWay([null])).toBeNull();
});

describe("banks and mail apps named after an everyday word or a client", () => {
  it.each([
    "Chase",
    "Chime",
    "Citi",
    "Fidelity",
    "Vanguard",
    "Gusto",
    "Kraken",
    "Spark",
    "Schwab",
    "Strongbox",
    "Postbox",
  ])("%s is treated as Wise is", (name) => {
    const kind = (found: string | null) =>
      found === null || found === "unclear" ? found : "blocked";
    const answers = (app: string) => ({
      recent: blockedCategoryOfMenu(["File", "Open Recent", app], "TextEdit"),
      with: blockedCategoryOfMenu(["File", "Open With", app], "Finder") !== null,
      row: kind(way("Finder", "row", app)),
      button: kind(way("Notion", "button", app)),
      link: kind(inPage("link", app)),
    });
    expect(answers(name)).toEqual(answers("Wise"));
    expect(answers(name)).toMatchObject({ recent: null, with: true });
  });

  it.each(["Robinhood", "QuickBooks", "Quicken", "Wells Fargo", "E*TRADE", "Authy"])(
    "%s is the app wherever a menu offers to open something with it",
    (name) => {
      expect(blockedCategoryOfMenu(["File", "Open With", name], "Finder")).not.toBeNull();
      expect(blockedCategoryOfMenu(["Share", `Send to ${name}`], "Pages")).not.toBeNull();
    },
  );

  it.each(["QuickBooks export.xlsx", "Quicken notes", "Chase statement.pdf", "Fidelity 401k.pdf"])(
    "a file may be called %s",
    (name) => {
      expect(blockedCategoryOfMenu(["File", "Open Recent", name], "TextEdit")).toBeNull();
      expect(way("Finder", "row", name)).toBeNull();
    },
  );
});
