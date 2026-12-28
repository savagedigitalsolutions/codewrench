import { describe, expect, it } from "@effect/vitest";

import {
  blockedMenuCategory,
  confirmKindOfName,
  type PageParts,
  pressOfKeys,
  pressOpens,
  wayOfPress,
} from "../../../desktop/src/hostControl/handsPolicy.ts";
import { keysPressed, planAction } from "../../../desktop/src/hostControl/hostControlActions.ts";
import { blockedAppCategory } from "../../../desktop/src/hostControl/hostControlPolicy.ts";
import {
  checkPlannerAction,
  isBlockedApp,
  type PlannerElement,
  type PlannerScreen,
} from "./ComputerPlannerActions.ts";
import { isRiskyMenu } from "./ComputerPlannerRisk.ts";

const screenWith = (elements: ReadonlyArray<PlannerElement>): PlannerScreen => ({
  os: "macos",
  app: "Pages",
  title: "Draft",
  truncated: false,
  windows: [],
  elements,
});
const button = (name: string): PlannerElement => ({
  ref: "e1",
  role: "button",
  name,
  bounds: { x: 0, y: 0, width: 10, height: 10 },
  enabled: true,
  focused: false,
  actions: ["press"],
});
const isHeld = (name: string) => {
  const check = checkPlannerAction(
    { action: "press_element", ref: "e1" },
    screenWith([button(name)]),
    {
      shown: ["e1"],
    },
  );
  return !check.ok;
};

const VERBS = (
  "Send|Sends|Resend|Submit|Submits|Reply|Invite|Email|Text|Notify|Forward|Deliver|Schedule|Sign|" +
  "Pay|Pays|Buy|Buys|Purchase|Checkout|Subscribe|Donate|Transfer|Refund|Charge|Withdraw|Order|" +
  "Delete|Deletes|Remove|Removes|Erase|Erases|Discard|Trash|Overwrite|Revoke|Reset|Unsubscribe|" +
  "Publish|Publishes|Merge|Deploy|Post|Share|Tweet|Comment|Update|" +
  "Open|Copy|Paste|Save|Edit|View|Print|Find|Zoom|Close|Rename|Filter|Sort|Next"
).split("|");
const OBJECTS = [
  "",
  " Now",
  " Later",
  " All",
  " Invoices",
  " Credits",
  " Duplicates",
  " to Client",
  " Order",
  " to Back",
  " Background",
  "…",
];
const NAMES = VERBS.flatMap((verb) => OBJECTS.map((object) => verb + object));

describe("names on the desktop and in the planner", () => {
  it("are held in the planner whenever the desktop asks", () => {
    const asked = NAMES.filter((name) => confirmKindOfName(name) !== null);
    expect(asked).toEqual(
      expect.arrayContaining([
        "Post Invoices",
        "Sends Later",
        "Buys Credits",
        "Removes Duplicates",
      ]),
    );
    expect(asked.filter((name) => !isHeld(name))).toEqual([]);
    expect(asked.filter((name) => !isRiskyMenu(["Tools", name]))).toEqual([]);
  });

  it("are asked about on the desktop whenever the planner holds a menu item for its name", () => {
    const held = NAMES.filter((name) => isRiskyMenu(["Tools", name]));
    expect(held.length).toBeGreaterThan(100);
    expect(held.filter((name) => confirmKindOfName(name) === null)).toEqual([]);
  });

  it("differ only where the planner knows more: Mail Merge, which opens a dialog", () => {
    expect(confirmKindOfName("Mail Merge")).toBe("publish");
    expect(isRiskyMenu(["Tools", "Mail Merge"])).toBe(false);
  });
});

describe("apps on the desktop and in the planner", () => {
  it.each(
    (
      "Mail|Outlook|Slack|Messages|WhatsApp|Phone Link|1Password|Keeper|Proton Pass|Cash App|Zelle|" +
      "Wise|PayPal|Terminal|iTerm2|Warp|WarpPreview|Rio|Wave|Termius|kitty|Hyper|Tabby|PuTTY|" +
      "Visual Studio Code|Cursor|Windsurf|Zed|Xcode|PyCharm|System Settings|Task Manager|CodeWrench"
    ).split("|"),
  )("are blocked by name on both: %s", (name) => {
    expect(blockedAppCategory({ id: "com.example.unknown", name })).not.toBeNull();
    expect(isBlockedApp(name)).toBe(true);
    const check = checkPlannerAction(
      { action: "press_keys", keys: "a" },
      { ...screenWith([]), app: name },
      { shown: [] },
    );
    expect(check).toMatchObject({ ok: false, refusal: "blocked_app" });
  });

  it.each(["Finder", "Google Chrome", "Pages", "Notes", "Photos", "Wave Editor", "Barcode"])(
    "are open on both: %s",
    (name) => {
      expect(blockedAppCategory({ id: "com.example.unknown", name })).toBeNull();
      expect(isBlockedApp(name)).toBe(false);
    },
  );
});

describe("sites that move money", () => {
  it.each([
    ["https://cash.app/account", "Home"],
    ["https://enroll.zellepay.com/", "Home"],
    ["https://wise.com/home", "Home"],
    [undefined, "Home | Wise"],
    [undefined, "Cash App"],
  ])("are blocked by address or title: %s %s", (address, title) => {
    const on: PlannerScreen = {
      ...screenWith([button("Next")]),
      app: "Safari",
      title,
      ...(address === undefined ? {} : { address }),
    };
    expect(
      checkPlannerAction({ action: "press_element", ref: "e1" }, on, { shown: ["e1"] }),
    ).toEqual({
      ok: false,
      refusal: "blocked_app",
    });
  });

  it("leaves a page about wise words open", () => {
    const on: PlannerScreen = {
      ...screenWith([button("Next")]),
      app: "Safari",
      title: "Wise Words for a Wedding Speech",
      address: "https://example.com/speech",
    };
    expect(
      checkPlannerAction({ action: "press_element", ref: "e1" }, on, { shown: ["e1"] }).ok,
    ).toBe(true);
  });
});

it.each(["/Users/alex/code/", "/Users/alex/Documents/Services/", "/Users/alex/Documents/Wise/"])(
  "still opens a folder with the plain name of a blocked app: %s",
  (target) => {
    expect(
      checkPlannerAction({ action: "open_target", target }, screenWith([]), { shown: [] }),
    ).toMatchObject({
      ok: true,
    });
  },
);

describe("ways to a blocked app on the desktop and in the planner", () => {
  type Os = PlannerScreen["os"];
  const page: PlannerElement = {
    ...button("Work"),
    ref: "p",
    role: "web_area",
    actions: [],
  };
  const answerOf = (check: ReturnType<typeof checkPlannerAction>) =>
    check.ok ? "free" : check.refusal === "blocked_app" ? "blocked" : "asks";
  const desktopOf = (on: PlannerScreen, allowTerminals = false) => {
    const window = {
      app: { id: `com.example.${on.app}`, name: on.app },
      os: on.os === "macos" ? ("mac" as const) : ("windows" as const),
      allowTerminals,
    };
    const parts = { ...on, address: on.address ?? null, window, isFiles: on.app === "Finder" };
    return parts as unknown as PageParts;
  };
  const answerOfWay = (way: ReturnType<typeof wayOfPress>) =>
    way === null ? "free" : way === "unclear" ? "asks" : "blocked";
  const both = (on: PlannerScreen) => [
    answerOfWay(wayOfPress(on.elements.slice(-1) as never, desktopOf(on))),
    answerOf(checkPlannerAction({ action: "press_element", ref: "e1" }, on, { shown: ["e1"] })),
  ];
  const inPage = (one: Partial<PlannerElement>): PlannerScreen => ({
    ...screenWith([page, { ...button("Next"), parent: "p", ...one }]),
    app: "Safari",
    title: "Work",
    address: "https://example.com/work",
  });

  it.each([
    ["mailto", "blocked"],
    ["slack", "blocked"],
    ["ms-settings", "blocked"],
    ["figma", "asks"],
    ["zoommtg", "asks"],
    ["https", "free"],
    ["blob", "free"],
    ["ftp", "free"],
    ["webcal", "free"],
    ["maps", "free"],
    ["view-source", "free"],
  ])("agree on a link with %s", (linkScheme, answer) => {
    expect(both(inPage({ role: "link", linkScheme }))).toEqual([answer, answer]);
  });

  it.each([
    ["Open in Slack", "blocked"],
    ["Continue in the WhatsApp app", "blocked"],
    ["Open in Messages", "asks"],
    ["Slack integration", "free"],
    ["Open messages", "free"],
  ])("agree on a button in a page: %s", (name, answer) => {
    expect(both(inPage({ name }))).toEqual([answer, answer]);
  });

  it.each([
    ["Pages", "button", "Toggle Terminal", "blocked"],
    ["Pages", "button", "Mail", "blocked"],
    ["Pages", "button", "Settings", "free"],
    ["Pages", "button", "Warp", "free"],
    ["Finder", "row", "Terminal.app", "blocked"],
    ["Finder", "row", "Mail List.docx", "free"],
    ["Finder", "row", "Bank", "free"],
    ["Numbers", "cell", "Email", "free"],
    ["Notes", "tab", "Teams", "free"],
    ["Safari", "button", "Messages", "asks"],
  ])("agree in %s on a %s: %s", (app, role, name, answer) => {
    const one = { ...button(name), role };
    expect(both({ ...screenWith([one]), app })).toEqual([answer, answer]);
  });

  it.each([
    [["File", "Share", "Mail"], "blocked"],
    [["View", "Toggle Terminal"], "blocked"],
    [["Pages", "Settings"], "free"],
    [["Tools", "Mail Merge"], "free"],
  ] as const)("agree on a menu: %j", (path, answer) => {
    const on = screenWith([]);
    const owner = desktopOf(on).window!;
    const planner = checkPlannerAction({ action: "choose_menu", path: [...path] }, on, {
      shown: [],
    });
    expect([
      blockedMenuCategory(path, owner) === null ? "free" : "blocked",
      answerOf(planner),
    ]).toEqual([answer, answer]);
  });

  /** The answer to a key on the desktop, and in the planner. */
  const bothKeys = (on: PlannerScreen, keys: string): ReadonlyArray<string> => {
    const system = on.os === "macos" ? "mac" : "windows";
    const plan = planAction({ _tag: "key", combo: keys }, null, system);
    if (plan.kind !== "keyboard") throw new Error(plan.kind);
    const focused = on.elements.find((one) => one.focused);
    const verdict = pressOfKeys(keysPressed(plan.steps, system), focused as never, desktopOf(on));
    const desktop =
      verdict === "unseen"
        ? "asks"
        : typeof verdict === "string"
          ? "free"
          : verdict.blocked
            ? "blocked"
            : "asks";
    const shown = on.elements.map(({ ref }) => ref);
    return [desktop, answerOf(checkPlannerAction({ action: "press_keys", keys }, on, { shown }))];
  };

  const row = (name: string) => ({
    ...screenWith([{ ...button(name), role: "row", selected: true, focused: true }]),
    app: "Finder",
  });
  /** The same in a list that has a column for the kind. */
  const ofKind = (name: string, kind: string, app = "Finder"): PlannerScreen => ({
    ...screenWith([
      { ...button(name), role: "row", selected: true, focused: true },
      { ...button(kind), ref: "k", role: "text", parent: "e1", actions: [] },
    ]),
    app,
  });

  // On Windows pressing a file opens it, like a double click. On a Mac it only selects it.
  it.each([
    ["macos", "Finder", "Bank", "press", "free"],
    ["macos", "Finder", "Terminal", "press", "blocked"],
    ["windows", "File Explorer", "Bank", "press", "asks"],
    ["windows", "File Explorer", "Bank", "select", "free"],
    ["windows", "File Explorer", "Slack", "press", "blocked"],
    ["windows", "File Explorer", "Budget", "press", "free"],
    ["windows", "Excel", "Bank", "press", "free"],
  ] as const)("agree on pressing a file on %s in %s: %s, %s", (os, app, name, how, answer) => {
    const file = { ...button(name), role: "list_item", actions: ["press", "select"] };
    const on = { ...screenWith([file as PlannerElement]), app, os };
    const action = { action: "press_element", ref: "e1", how } as const;
    expect([
      answerOfWay(
        wayOfPress(on.elements as never, desktopOf(on), pressOpens(how, desktopOf(on).window)),
      ),
      answerOf(checkPlannerAction(action, on, { shown: ["e1"] })),
    ]).toEqual([answer, answer]);
  });

  const tips = {
    ...screenWith([{ ...button("Open Slack"), accessKey: "Alt, H, O" }]),
    keyTips: true,
  };
  it.each([
    ["macos", "cmd+o", row("Terminal"), "blocked"],
    ["macos", "cmd+o", { ...row("Terminal"), title: "Applications" }, "blocked"],
    ["macos", "cmd+down", { ...row("Slack"), title: "Recents" }, "blocked"],
    ["macos", "enter", row("1Password"), "blocked"],
    ["windows", "enter", { ...row("Windows Terminal"), app: "File Explorer" }, "blocked"],
    ["windows", "enter", { ...row("Outlook"), app: "explorer.exe" }, "blocked"],
    ["windows", "enter", { ...row("Teams"), app: "File Explorer" }, "asks"],
    ["windows", "space", { ...row("Teams"), app: "File Explorer" }, "free"],
    ["windows", "enter", ofKind("Slack", "File folder", "File Explorer"), "free"],
    ["macos", "cmd+o", ofKind("Bank", "Folder"), "free"],
    ["macos", "cmd+down", ofKind("Terminal", "PDF document"), "free"],
    ["macos", "cmd+o", ofKind("Bank", "Application"), "blocked"],
    ["macos", "cmd+down", row("Terminal.app"), "blocked"],
    ["macos", "cmd+o", row("Bank"), "asks"],
    ["macos", "cmd+down", row("Messages"), "asks"],
    ["macos", "cmd+o", row("Budget.xlsx"), "free"],
    ["macos", "enter", inPage({ role: "link", linkScheme: "tel", focused: true }), "blocked"],
    ["windows", "enter", inPage({ role: "link", linkScheme: "figma", focused: true }), "asks"],
    ["windows", "o", tips, "blocked"],
    ["windows", "x", tips, "asks"],
    ["windows", "o", { ...tips, keyTips: false }, "free"],
    ["windows", "o", { ...tips, keyTips: undefined }, "blocked"],
  ] as ReadonlyArray<readonly [Os, string, PlannerScreen, string]>)(
    "agree on keys on %s: %s",
    (os, keys, screen, answer) => {
      expect(bothKeys({ ...screen, os }, keys)).toEqual([answer, answer]);
    },
  );

  it("agree on a terminal the owner allowed", () => {
    const on = { ...screenWith([button("Toggle Terminal")]), app: "Pages" };
    const context = { shown: ["e1"], allowTerminals: true };
    expect(answerOfWay(wayOfPress(on.elements as never, desktopOf(on, true)))).toBe("free");
    expect(answerOf(checkPlannerAction({ action: "press_element", ref: "e1" }, on, context))).toBe(
      "free",
    );
  });

  describe("with a menu open on Windows", () => {
    type Item = readonly [name: string, accessKey?: string];
    const menuOf = (items: ReadonlyArray<Item>, beside?: Item): PlannerScreen => ({
      ...screenWith([
        ...(beside ? [{ ...button(beside[0]), ref: "b", accessKey: beside[1] }] : []),
        { ...button("Context"), ref: "m", role: "menu", actions: [] },
        ...items.map(([name, accessKey], at) => ({
          ...button(name),
          ref: `i${at}`,
          role: "menu_item",
          parent: "m",
          accessKey,
        })),
      ] as ReadonlyArray<PlannerElement>),
      os: "windows",
    });
    const cases: ReadonlyArray<readonly [ReadonlyArray<Item>, Item?]> = [
      [
        [["Delete"], ["Copy"]],
        ["Details", "Alt+D"],
      ],
      [[["Delete"], ["Copy"]]],
      [
        [["Mail"], ["Copy"]],
        ["Maximize", "Alt+M"],
      ],
      [[["Open in Terminal"]], ["Options", "Alt+O"]],
      [[["Copy"]], ["Open Slack", "Alt+O"]],
      [[["Copy"]], ["Delete", "Alt+D"]],
      [
        [
          ["Copy", "C"],
          ["Delete", "D"],
        ],
        ["Send", "Alt+S"],
      ],
      [
        [["Copy", "C"], ["Cut"], ["Delete"]],
        ["Close", "Alt+C"],
      ],
      [[["Details", "D"], ["Delete"]]],
    ];
    const rank = ["free", "asks", "blocked"];

    it.each([
      ["d", 0, "asks"],
      ["m", 2, "blocked"],
      ["o", 3, "blocked"],
      ["d", 8, "asks"],
      // Known to be the harmless one.
      ["c", 6, "free"],
    ] as const)("agree on %s in case %d", (key, at, answer) => {
      const [items, beside] = cases[at]!;
      expect(bothKeys({ ...menuOf(items, beside), menuMode: true }, key)).toEqual([answer, answer]);
    });

    it.each([
      ["Send To", "n", "free"],
      ["Se&nd to", "n", "free"],
      ["Send", "s", "asks"],
      ["Send To John", "n", "asks"],
    ] as const)("agree on %s, which only the submenu does not ask about", (name, key, answer) => {
      const items: ReadonlyArray<Item> = [
        [name, key],
        ["Copy", "C"],
      ];
      expect(bothKeys({ ...menuOf(items), menuMode: true }, key)).toEqual([answer, answer]);
    });

    it("are never freer for knowing so, but for a letter an item is known to have", () => {
      for (const [items, beside] of cases) {
        for (const key of "abcdefghijklmnopqrstuvwxyz") {
          if (items.some(([, accessKey]) => accessKey?.toLowerCase() === key)) continue;
          const on = menuOf(items, beside);
          for (const tips of [{}, { keyTips: false }, { keyTips: true }]) {
            const without = bothKeys({ ...on, ...tips }, key);
            const known = bothKeys({ ...on, ...tips, menuMode: true }, key);
            for (const side of [0, 1]) {
              expect(
                rank.indexOf(known[side]!),
                `${key} in ${JSON.stringify(items)}`,
              ).toBeGreaterThanOrEqual(rank.indexOf(without[side]!));
            }
          }
        }
      }
    });
  });
});
