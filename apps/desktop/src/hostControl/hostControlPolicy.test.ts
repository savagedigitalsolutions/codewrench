import { describe, expect, it } from "vite-plus/test";

import {
  approvedAppSet,
  blockedAppCategory,
  blockedTitleCategory,
  checkWindow,
} from "./hostControlPolicy.ts";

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

  it("blocks CodeWrench itself by its own process", () => {
    expect(
      blockedAppCategory(
        { id: "com.github.Electron", name: "Electron", pid: 99 },
        { ownPids: [99] },
      ),
    ).toBe("codewrench");
  });

  it("catches webmail and checkout pages by their window title", () => {
    expect(blockedTitleCategory("Inbox (3) - owner@example.com - Gmail")).toBe("mail");
    expect(blockedTitleCategory("Checkout | Store")).toBe("banking");
    expect(blockedTitleCategory("Conversations - LeadConnector")).toBe("messaging");
    expect(blockedTitleCategory("Google Docs")).toBeNull();
    expect(blockedTitleCategory(null)).toBeNull();
  });
});

describe("checkWindow", () => {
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
