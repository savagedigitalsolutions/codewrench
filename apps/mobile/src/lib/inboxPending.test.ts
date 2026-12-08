import { DEFAULT_INBOX_STATE, type InboxState } from "@t3tools/contracts";
import { suggestionKeyFromLegacy } from "@t3tools/shared/director2Board";
import { describe, expect, it } from "vite-plus/test";

import {
  dropSentInboxOps,
  migrateDirectorDeviceLists,
  parseInboxPending,
  queueInboxPending,
  resolvePhoneInbox,
} from "./inboxPending";

const AT = "2026-11-10T08:00:00.000Z";
const NOW = Date.parse("2026-11-10T09:00:00.000Z");
const put = (key: string) => ({
  op: "put" as const,
  list: "suggestionsAside" as const,
  key,
  at: AT,
});
const withAside = (...keys: string[]): InboxState => ({
  ...DEFAULT_INBOX_STATE,
  suggestionsAside: keys.map((key) => ({ key, at: AT })),
});

describe("phone inbox changes", () => {
  it("keeps unsent changes per server and drops malformed ones on load", () => {
    const pending = queueInboxPending(queueInboxPending({}, "home", put("a")), "work", put("b"));
    expect(Object.keys(pending)).toEqual(["home", "work"]);
    expect(parseInboxPending(JSON.parse(JSON.stringify(pending)))).toEqual(pending);
    expect(parseInboxPending({ home: [{ op: "put", list: "nope", key: "a", at: AT }] })).toEqual(
      {},
    );
    expect(parseInboxPending("broken")).toEqual({});
  });

  it("shows the server's state with unsent changes applied, also with no server state", () => {
    const shown = resolvePhoneInbox({
      server: withAside("a"),
      saved: undefined,
      pending: [put("b"), { op: "remove", list: "suggestionsAside", key: "a" }],
      nowMs: NOW,
    });
    expect(shown.state.suggestionsAside.map((entry) => entry.key)).toEqual(["b"]);
    const offline = resolvePhoneInbox({
      server: null,
      saved: undefined,
      pending: [put("b")],
      nowMs: NOW,
    });
    expect(offline.state.suggestionsAside.map((entry) => entry.key)).toEqual(["b"]);
  });

  it("holds what was just saved until the server sends something newer", () => {
    const saved = { basis: withAside("a"), state: withAside("a", "b") };
    const stale = resolvePhoneInbox({ server: withAside("a"), saved, pending: [], nowMs: NOW });
    expect(stale.state.suggestionsAside.map((entry) => entry.key)).toEqual(["a", "b"]);
    const newer = resolvePhoneInbox({ server: withAside("c"), saved, pending: [], nowMs: NOW });
    expect(newer.state.suggestionsAside.map((entry) => entry.key)).toEqual(["c"]);
  });

  it("drops only what was sent, keeping a change made meanwhile", () => {
    const pending = queueInboxPending(queueInboxPending({}, "home", put("a")), "home", put("b"));
    expect(dropSentInboxOps(pending, "home", [put("a")])).toEqual({ home: [put("b")] });
    expect(dropSentInboxOps(pending, "home", [put("a"), put("b")])).toEqual({});
  });

  it("moves the old device lists to every server once, under newer changes", () => {
    // The old lists kept the whole item as the key.
    const old = JSON.stringify(["item-a", "Reply to Jo"]);
    const key = suggestionKeyFromLegacy(old) ?? "";
    const moved = migrateDirectorDeviceLists(
      {
        directorSuggestionsAside: [old],
        directorVoiceAsksDone: [7],
        inboxPending: { home: [{ op: "remove", list: "suggestionsAside", key }] },
      },
      ["home", "work"],
      AT,
    );
    expect(moved?.directorSuggestionsAside).toEqual([]);
    expect(moved?.directorVoiceAsksDone).toEqual([]);
    const work = resolvePhoneInbox({
      server: null,
      saved: undefined,
      pending: moved?.inboxPending.work,
      nowMs: NOW,
    }).state;
    expect(work.suggestionsAside.map((entry) => entry.key)).toEqual([key]);
    expect(work.voiceAsksDone.map((entry) => entry.key)).toEqual(["7"]);
    const home = resolvePhoneInbox({
      server: null,
      saved: undefined,
      pending: moved?.inboxPending.home,
      nowMs: NOW,
    }).state;
    expect(home.suggestionsAside).toHaveLength(0);
    expect(migrateDirectorDeviceLists({}, ["home"], AT)).toBeNull();
    expect(migrateDirectorDeviceLists({ directorSuggestionsAside: ["a"] }, [], AT)).toBeNull();
  });
});
