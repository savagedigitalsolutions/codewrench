import { blockedTitleCategory } from "@t3tools/shared/blockedApps";
import { describe, expect, it } from "vite-plus/test";

import { approvedAppSet, blockedAppCategory, checkWindow } from "./hostControlPolicy.ts";

const safari = { id: "com.apple.Safari", name: "Safari", pid: 10 };
const session = { approved: approvedAppSet([safari]), allowTerminals: false };

describe("host control block list", () => {
  it("blocks mail, messaging, passwords, banking and system apps by id or name", () => {
    expect(blockedAppCategory({ id: "com.apple.mail", name: "Mail" })).toBe("mail");
    expect(blockedAppCategory({ id: "olk.exe", name: "Outlook (new)" })).toBe("mail");
    expect(blockedAppCategory({ id: "net.whatsapp.WhatsApp", name: "WhatsApp" })).toBe("messaging");
    expect(blockedAppCategory({ id: "com.1password.1password", name: "1Password" })).toBe(
      "passwords",
    );
    expect(blockedAppCategory({ id: "com.example.unknown", name: "Chase Mobile Banking" })).toBe(
      "banking",
    );
    expect(blockedAppCategory({ id: "com.apple.systempreferences", name: "System Settings" })).toBe(
      "system",
    );
    expect(blockedAppCategory({ id: "pwsh.exe", name: "PowerShell 7" })).toBe("terminal");
    expect(blockedAppCategory(safari)).toBeNull();
  });

  it("blocks terminals whose name does not say so, on both platforms", () => {
    const terminals = [
      { id: "co.zeit.hyper", name: "Hyper" },
      { id: "org.tabby", name: "Tabby" },
      { id: "dev.warp.Warp-Stable", name: "Warp" },
      { id: "dev.warp.Warp-Preview", name: "WarpPreview" },
      { id: "net.kovidgoyal.kitty", name: "kitty" },
      { id: "hyper.exe", name: "Hyper" },
      { id: "tabby.exe", name: "Tabby" },
      { id: "warp.exe", name: "Warp" },
      { id: "kitty.exe", name: "kitty" },
    ];
    expect(terminals.filter((app) => blockedAppCategory(app) !== "terminal")).toEqual([]);
  });

  it.each([
    ["com.raphaelamorim.rio", "terminal"],
    ["dev.commandline.waveterm", "terminal"],
    ["com.termius-dmg.mac", "terminal"],
    ["dev.warp.Warp-Preview", "terminal"],
    ["com.microsoft.VSCode", "terminal"],
    ["com.todesktop.230313mzl4w4u92", "terminal"],
    ["com.jetbrains.pycharm", "terminal"],
    ["dev.zed.Zed", "terminal"],
    ["com.apple.dt.Xcode", "terminal"],
    ["Code.exe", "terminal"],
    ["devenv.exe", "terminal"],
    ["com.apple.ScriptEditor2", "terminal"],
    ["com.keepersecurity.passwordmanager", "passwords"],
    ["keeperpasswordmanager.exe", "passwords"],
    ["com.apple.keychainaccess", "passwords"],
  ])("goes by the id when the name says nothing: %s", (id, category) => {
    expect(blockedAppCategory({ id, name: "Workspace" })).toBe(category);
  });

  it.each([
    ["Rio", "terminal"],
    ["Wave", "terminal"],
    ["Termius", "terminal"],
    ["WarpPreview", "terminal"],
    ["Visual Studio Code", "terminal"],
    ["Cursor", "terminal"],
    ["Keeper", "passwords"],
    ["Cash App", "banking"],
    ["Zelle", "banking"],
    ["Wise", "banking"],
  ])("goes by the name when the id is not listed: %s", (name, category) => {
    expect(blockedAppCategory({ id: "com.example.unknown", name })).toBe(category);
  });

  it("does not let the owner's terminal tick cover a bank", () => {
    const app = { id: "com.apple.Terminal", name: "My Bank", pid: 4 };
    const ticked = { approved: approvedAppSet([app]), allowTerminals: true };
    expect(blockedAppCategory(app)).toBe("banking");
    expect(checkWindow({ app, title: "Accounts" }, ticked)).toMatchObject({ ok: false });
  });

  it("blocks CodeWrench itself by its own process", () => {
    expect(
      blockedAppCategory(
        { id: "com.github.Electron", name: "Electron", pid: 99 },
        { ownPids: [99] },
      ),
    ).toBe("codewrench");
  });

  it("catches webmail and checkout pages by their window title", () => {
    expect(blockedTitleCategory("Inbox (3) - owner@example.com - Gmail", true)).toBe("mail");
    expect(blockedTitleCategory("Checkout | Store", true)).toBe("banking");
    expect(blockedTitleCategory("Home | Wise", true)).toBe("banking");
    expect(blockedTitleCategory("Cash App", true)).toBe("banking");
    expect(blockedTitleCategory("Conversations - LeadConnector", true)).toBe("messaging");
    expect(blockedTitleCategory("Google Docs", true)).toBeNull();
    expect(blockedTitleCategory(null, true)).toBeNull();
  });
});

describe("checkWindow", () => {
  const words = { id: "com.example.words", name: "Jotter", pid: 6 };
  it.each([
    [safari, false],
    [{ id: "com.example.fast", name: "Fast Browser", pid: 7 }, false],
    [words, true],
  ])("reads a section that is only Wise as the bank in a browser: %j", (app, ok) => {
    const one = { approved: approvedAppSet([app]), allowTerminals: false };
    expect(checkWindow({ app, title: "Home | Wise" }, one).ok).toBe(ok);
    expect(checkWindow({ app, title: "Checkout | Store" }, one).ok).toBe(false);
  });

  it.each(["Orion", "Dia", "ChatGPT Atlas", "Comet", "DuckDuckGo", "Zen"])(
    "goes by the title in %s, as in Safari",
    (name) => {
      const app = { id: "com.example.unlisted", name, pid: 8 };
      const one = { approved: approvedAppSet([app]), allowTerminals: false };
      expect(checkWindow({ app, title: "Inbox (3) - Gmail" }, one).ok).toBe(false);
      expect(checkWindow({ app, title: "Home | Wise" }, one).ok).toBe(false);
      expect(checkWindow({ app, title: "Recipes" }, one).ok).toBe(true);
    },
  );

  it("reads it as the bank where the title names a browser", () => {
    const one = { approved: approvedAppSet([words]), allowTerminals: false };
    expect(checkWindow({ app: words, title: "Home | Wise - Google Chrome" }, one).ok).toBe(false);
  });

  it("allows an approved app's ordinary window", () => {
    expect(checkWindow({ app: safari, title: "Docs" }, session)).toEqual({ ok: true, app: safari });
  });

  it("refuses apps the owner did not approve, even harmless ones", () => {
    const verdict = checkWindow(
      { app: { id: "com.apple.Notes", name: "Notes", pid: 3 }, title: null },
      session,
    );
    expect(verdict).toMatchObject({ ok: false });
  });

  it("refuses a blocked page inside an approved browser", () => {
    expect(checkWindow({ app: safari, title: "Missive" }, session)).toMatchObject({ ok: false });
  });

  it("refuses an elevated window and says why", () => {
    const verdict = checkWindow({ app: safari, title: "Docs", elevated: true }, session);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain("administrator");
  });

  it("allows a terminal only when the owner ticked the box", () => {
    const terminal = { id: "com.apple.Terminal", name: "Terminal", pid: 4 };
    const approved = approvedAppSet([terminal]);
    expect(
      checkWindow({ app: terminal, title: "zsh" }, { approved, allowTerminals: false }).ok,
    ).toBe(false);
    expect(
      checkWindow({ app: terminal, title: "zsh" }, { approved, allowTerminals: true }).ok,
    ).toBe(true);
  });

  it("never allows mail, whatever was approved", () => {
    const mail = { id: "com.apple.mail", name: "Mail", pid: 5 };
    expect(
      checkWindow(
        { app: mail, title: null },
        { approved: approvedAppSet([mail]), allowTerminals: true },
      ).ok,
    ).toBe(false);
  });
});
