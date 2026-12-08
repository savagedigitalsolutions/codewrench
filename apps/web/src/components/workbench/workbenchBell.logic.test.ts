import type { AgentApproval } from "@t3tools/contracts";
import { DEFAULT_INBOX_STATE } from "@t3tools/contracts";
import type { DirectorNeed } from "@t3tools/shared/director2Board";
import { applyInboxOps, bellSignature } from "@t3tools/shared/inboxState";
import { describe, expect, it } from "vite-plus/test";

import { bellBadge, bellReadAllTime, bellRows, bellThreadOpensBeside } from "./workbenchBell.logic";

const need = (over: Partial<DirectorNeed> = {}): DirectorNeed => ({
  key: "question:item-1",
  kind: "question",
  label: "Director asks",
  text: "May the desk email the client?",
  at: "2026-11-10T08:00:00.000Z",
  signature: "item-1:1",
  ...over,
});

const signIn = {
  _tag: "sign_in",
  id: "approval-1",
  agentLabel: "SEO",
  host: "search.google.com",
  createdAt: "2026-11-10T09:00:00.000Z",
} as unknown as AgentApproval;

describe("bellRows", () => {
  it("lists the Director's needs and the agents' approvals in plain words, newest first", () => {
    const rows = bellRows(
      [need(), need({ key: "stopped:item-2", kind: "stopped", label: "Stopped", signature: "s" })],
      [signIn],
      DEFAULT_INBOX_STATE,
    );
    expect(rows.map((row) => [row.key, row.label, row.tone, row.unread])).toEqual([
      ["approval:sign_in:approval-1", "SEO needs you to sign in", "warning", true],
      ["director:question:item-1", "Director asks", "info", true],
      ["director:stopped:item-2", "Stopped", "danger", true],
    ]);
    expect(rows[0]?.text).toBe("search.google.com");
  });

  it("is empty when the board gave nothing, so the bell still works without the Director", () => {
    expect(bellRows([], [], DEFAULT_INBOX_STATE)).toEqual([]);
  });

  it("keeps an entry read until it has news, and Mark All Read alone does not hide it", () => {
    const read = applyInboxOps(
      DEFAULT_INBOX_STATE,
      [
        {
          op: "put",
          list: "bellRead",
          key: "director:question:item-1",
          at: "2026-11-10T08:05:00.000Z",
          value: bellSignature("item-1:1"),
        },
      ],
      Date.parse("2026-11-10T08:05:00.000Z"),
    );
    expect(bellRows([need()], [], read)[0]?.unread).toBe(false);
    // A new question on the same item is news.
    expect(bellRows([need({ signature: "item-1:2" })], [], read)[0]?.unread).toBe(true);

    const readAll = { ...DEFAULT_INBOX_STATE, bellReadBefore: "2026-11-10T23:00:00.000Z" };
    expect(bellRows([need()], [], readAll)[0]?.unread).toBe(true);
  });
});

describe("bellThreadOpensBeside", () => {
  it("opens beside the board only for an agent's thread where the Director is on", () => {
    const yes = { directorOn: true, sameEnvironment: true, agentThread: true };
    expect(bellThreadOpensBeside(yes)).toBe(true);
    expect(bellThreadOpensBeside({ ...yes, agentThread: false })).toBe(false);
    expect(bellThreadOpensBeside({ ...yes, directorOn: false })).toBe(false);
    expect(bellThreadOpensBeside({ ...yes, sameEnvironment: false })).toBe(false);
  });
});

describe("bellReadAllTime", () => {
  it("covers every listed entry even when a server clock runs ahead", () => {
    const now = Date.parse("2026-11-10T10:00:00.000Z");
    expect(bellReadAllTime(["2026-11-10T09:00:00.000Z"], now)).toBe("2026-11-10T10:00:00.000Z");
    expect(bellReadAllTime(["2026-11-10T10:00:05.000Z", "nonsense"], now)).toBe(
      "2026-11-10T10:00:05.000Z",
    );
  });
});

describe("bellBadge", () => {
  it("counts the unread Director rows and threads together, and shows nothing at zero", () => {
    const rows = bellRows([need(), need({ key: "stopped:item-2", signature: "s" })], [signIn], {
      ...DEFAULT_INBOX_STATE,
    });
    const unreadThreads = 2;
    expect(bellBadge(rows.filter((row) => row.unread).length + unreadThreads)).toEqual({
      badge: 5,
      label: "Notifications, 5 Unread",
    });
    expect(bellBadge(0)).toEqual({ badge: null, label: "Notifications" });
  });

  it("stops the badge at 99 but still says the real number", () => {
    expect(bellBadge(240)).toEqual({ badge: 99, label: "Notifications, 240 Unread" });
  });
});
