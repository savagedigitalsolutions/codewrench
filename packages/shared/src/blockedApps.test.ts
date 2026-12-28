import { describe, expect, it } from "vite-plus/test";

import {
  blockedCategoryOfAppId,
  blockedCategoryOfAppName,
  blockedCategoryOfScheme,
  blockedSiteCategory,
  blockedTitleCategory,
  isEditorName,
  isWholeBlockedName,
  strictestCategory,
} from "./blockedApps.ts";

describe("apps by what they are called", () => {
  it.each([
    ["Rio", "terminal"],
    ["Wave", "terminal"],
    ["Termius", "terminal"],
    ["WarpPreview", "terminal"],
    ["Warp Preview", "terminal"],
    ["/Applications/Rio.app", "terminal"],
    ["/Applications/Rio.app/", "terminal"],
    ["wave.exe", "terminal"],
    ["Visual Studio Code", "terminal"],
    ["VS Code", "terminal"],
    ["Cursor", "terminal"],
    ["Xcode", "terminal"],
    ["PyCharm CE", "terminal"],
    ["Keeper", "passwords"],
    ["Keeper Password Manager", "passwords"],
    ["Proton Pass", "passwords"],
    ["Cash App", "banking"],
    ["cash.app", "banking"],
    ["Zelle", "banking"],
    ["Wise", "banking"],
    ["Chase", "banking"],
    ["Chase Mobile", "banking"],
    ["Citi Mobile", "banking"],
    ["Robinhood", "banking"],
    ["Quicken Classic", "banking"],
    ["QuickBooks Desktop Pro 2024", "banking"],
    ["Wells Fargo Mobile", "banking"],
    ["E*TRADE", "banking"],
    ["Alliant Credit Union", "banking"],
    ["thinkorswim", "banking"],
    ["Kraken Desktop", "banking"],
    ["Webull: Investing & Trading", "banking"],
    ["Fidelity Trader+", "banking"],
    ["Active Trader Pro", "banking"],
    ["E-Trade", "banking"],
    ["Interactive Brokers", "banking"],
    ["Citibank", "banking"],
    ["Duo Mobile", "passwords"],
    ["Okta Verify", "passwords"],
    ["Spark – Email App by Readdle", "mail"],
    ["Authy Desktop", "passwords"],
    ["Google Authenticator", "passwords"],
    ["Microsoft Authenticator", "passwords"],
    ["Spark", "mail"],
    ["Mimestream", "mail"],
    ["HighLevel", "messaging"],
    ["Disk Utility", "system"],
    ["Slack", "messaging"],
    ["Ma\u0456l", "mail"],
  ])("%s: %s", (name, category) => {
    expect(blockedCategoryOfAppName(name)).toBe(category);
  });

  it.each([
    "Google Chrome",
    "Notes",
    "Finder",
    "Microwave",
    "Wave Editor",
    "Rio Carnival Photos",
    "Barcode Scanner",
    "Color Code Picker",
    "Wise Care Notes",
    "Photos",
    "Zed Notes",
    "Chase Scene Editor",
    "Kraken Image Optimizer",
    "Spark AR Studio",
    "Discover",
    "Google Gemini",
    "Authentic Fonts",
  ])("is not one: %s", (name) => {
    expect(blockedCategoryOfAppName(name)).toBeNull();
  });

  it("tells a whole name from a word inside one", () => {
    expect(isWholeBlockedName("Wave")).toBe(true);
    expect(isWholeBlockedName("Wave Form")).toBe(false);
  });
});

describe("apps by their id", () => {
  it.each([
    ["com.raphaelamorim.rio", "terminal"],
    ["dev.commandline.waveterm", "terminal"],
    ["com.termius-dmg.mac", "terminal"],
    ["dev.warp.Warp-Preview", "terminal"],
    ["com.microsoft.VSCode", "terminal"],
    ["com.jetbrains.intellij", "terminal"],
    ["Code.exe", "terminal"],
    ["com.keepersecurity.passwordmanager", "passwords"],
    ["com.intuit.QuickBooks2024", "banking"],
    ["com.quicken.Quicken", "banking"],
    ["QBW32.EXE", "banking"],
    ["Authy Desktop.exe", "passwords"],
    ["com.apple.finder", null],
    ["com.google.Chrome", null],
  ])("%s: %s", (id, category) => {
    expect(blockedCategoryOfAppId(id)).toBe(category);
  });
});

it("never lets a terminal hide something an owner cannot allow", () => {
  expect(strictestCategory(["terminal", "banking"])).toBe("banking");
  expect(strictestCategory([null, "terminal", undefined])).toBe("terminal");
  expect(strictestCategory([null])).toBeNull();
  expect(blockedCategoryOfAppName("Bank Terminal")).toBe("banking");
  expect(blockedCategoryOfAppName("Terminal Bank")).toBe("banking");
});

describe("sites and titles where money moves", () => {
  it.each(["cash.app", "www.cash.app", "zellepay.com", "wise.com", "enroll.zellepay.com"])(
    "blocks %s",
    (host) => {
      expect(blockedSiteCategory(host)).toBe("banking");
    },
  );

  it("matches the domain and not text inside another", () => {
    expect(blockedSiteCategory("otherwise.com")).toBeNull();
    expect(blockedSiteCategory("wise.com.example.org")).toBeNull();
  });

  it("knows a title by a section that is all name", () => {
    expect(blockedTitleCategory("Home | Wise", true)).toBe("banking");
    expect(blockedTitleCategory("Cash App", true)).toBe("banking");
    expect(blockedTitleCategory("Zelle - Send Money", true)).toBe("banking");
    expect(blockedTitleCategory("Wise words for a wedding speech", true)).toBeNull();
  });

  it("takes such a section for the bank only where sites are shown", () => {
    for (const title of ["Home | Wise", "Wise - Wikipedia", "Notes - Cash App"]) {
      expect(blockedTitleCategory(title, false), title).toBeNull();
    }
    for (const title of ["Wise", "Cash App", "Zelle - Send Money", "Checkout | Store"]) {
      expect(blockedTitleCategory(title, false), title).toBe("banking");
    }
    expect(blockedTitleCategory("Inbox - Gmail", false)).toBe("mail");
    expect(blockedCategoryOfAppName("Wise")).toBe("banking");
    expect(blockedSiteCategory("wise.com")).toBe("banking");
  });
});

it("knows an editor, which runs what it is given, by its whole name", () => {
  for (const name of ["Cursor", "Xcode", "Visual Studio Code", "VS Code", "Code"]) {
    expect(isEditorName(name), name).toBe(true);
  }
  for (const name of ["Cursor Position", "Code View", "Terminal", "Preview", ""]) {
    expect(isEditorName(name), name).toBe(false);
  }
});

it("knows what app a link starts by the start of its address", () => {
  for (const [scheme, category] of [
    ["mailto", "mail"],
    ["MSTeams:", "messaging"],
    ["ms-settings-bluetooth", "system"],
    ["com.slack.app", "messaging"],
    ["vscode", "terminal"],
    ["codewrench", "codewrench"],
  ] as const) {
    expect(blockedCategoryOfScheme(scheme), scheme).toBe(category);
  }
  for (const scheme of [
    "figma",
    "zoommtg",
    "spotify",
    "magnet",
    "https",
    "slackline",
    "telescope",
  ]) {
    expect(blockedCategoryOfScheme(scheme), scheme).toBeNull();
  }
});
