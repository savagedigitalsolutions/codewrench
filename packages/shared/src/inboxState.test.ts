import { DEFAULT_INBOX_STATE, INBOX_STATE_LIST_LIMIT, type InboxState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  applyInboxOps,
  inboxKeys,
  isBellEntryRead,
  legacyInboxOps,
  parseInboxOps,
  pruneInboxState,
  queueInboxOp,
  shortHash,
  threadBellIdentity,
  type InboxOp,
} from "./inboxState.ts";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const AT = "2026-11-10T11:00:00.000Z";
const put = (key: string, at = AT): InboxOp => ({ op: "put", list: "notNow", key, at });

describe("applyInboxOps", () => {
  it("puts an entry away once, newest last, and brings it back", () => {
    const state = applyInboxOps(DEFAULT_INBOX_STATE, [put("a"), put("b"), put("a")], NOW);
    expect(state.notNow.map((entry) => entry.key)).toEqual(["b", "a"]);
    const back = applyInboxOps(state, [{ op: "remove", list: "notNow", key: "b" }], NOW);
    expect([...inboxKeys(back.notNow)]).toEqual(["a"]);
  });

  it("applies a device's unsent changes on top of what the server has", () => {
    const server: InboxState = { ...DEFAULT_INBOX_STATE, notNow: [{ key: "phone", at: AT }] };
    const shown = applyInboxOps(server, [put("laptop")], NOW);
    expect([...inboxKeys(shown.notNow)]).toEqual(["phone", "laptop"]);
  });

  it("forgets put-away entries after 30 days and keeps at most 300 of each", () => {
    const old = "2026-10-01T00:00:00.000Z";
    const state = applyInboxOps(
      { ...DEFAULT_INBOX_STATE, notNow: [{ key: "old", at: old }] },
      Array.from({ length: INBOX_STATE_LIST_LIMIT + 5 }, (_, index) => put(`k${index}`)),
      NOW,
    );
    expect(state.notNow).toHaveLength(INBOX_STATE_LIST_LIMIT);
    expect(state.notNow[0]!.key).toBe("k5");
    expect(inboxKeys(state.notNow).has("old")).toBe(false);
  });

  it("keeps old read bell entries, so they never show as new again", () => {
    const state = pruneInboxState(
      { ...DEFAULT_INBOX_STATE, bellRead: [{ key: "t1", at: "2026-01-01T00:00:00.000Z" }] },
      NOW,
    );
    expect(state.bellRead).toHaveLength(1);
  });
});

describe("the bell", () => {
  const entry = { key: "thread-1", signature: "run-1:ready:2026-11-10T10:00:00.000Z", at: AT };

  it("reads one entry until it has something new to report", () => {
    const state = applyInboxOps(
      DEFAULT_INBOX_STATE,
      [{ op: "put", list: "bellRead", key: entry.key, at: AT, value: shortHash(entry.signature) }],
      NOW,
    );
    expect(isBellEntryRead(state, entry)).toBe(true);
    expect(isBellEntryRead(state, { ...entry, signature: "run-2:ready:later" })).toBe(false);
    expect(isBellEntryRead(DEFAULT_INBOX_STATE, entry)).toBe(false);
  });

  it("marks everything up to now read at once, and shows what comes later", () => {
    const state = applyInboxOps(
      { ...DEFAULT_INBOX_STATE, bellRead: [{ key: "x", at: AT, value: "1" }] },
      [{ op: "readAll", at: "2026-11-10T12:00:00.000Z" }],
      NOW,
    );
    expect(state.bellRead).toEqual([]);
    expect(isBellEntryRead(state, entry)).toBe(true);
    expect(isBellEntryRead(state, { ...entry, at: "2026-11-10T12:00:01.000Z" })).toBe(false);
    // An entry with no time of its own is read only by itself.
    expect(isBellEntryRead(state, { ...entry, at: null })).toBe(false);
  });

  it("never moves the read-all time backwards", () => {
    const state = applyInboxOps(
      { ...DEFAULT_INBOX_STATE, bellReadBefore: "2026-11-10T12:00:00.000Z" },
      [{ op: "readAll", at: "2026-11-09T00:00:00.000Z" }],
      NOW,
    );
    expect(state.bellReadBefore).toBe("2026-11-10T12:00:00.000Z");
  });
});

describe("queueInboxOp", () => {
  it("replaces an older unsent change to the same entry", () => {
    const ops = queueInboxOp(queueInboxOp([put("a"), put("b")], put("a", "later")), {
      op: "remove",
      list: "notNow",
      key: "b",
    });
    expect(ops).toEqual([put("a", "later"), { op: "remove", list: "notNow", key: "b" }]);
  });

  it("leaves out an entry the server could not store", () => {
    expect(queueInboxOp([], put("k".repeat(201)))).toEqual([]);
    expect(queueInboxOp([], put("  "))).toEqual([]);
    expect(
      queueInboxOp([], { op: "put", list: "notNow", key: "a", at: AT, value: "v".repeat(65) }),
    ).toEqual([]);
  });

  it("drops unsent single reads when everything is marked read", () => {
    const ops = queueInboxOp(
      [put("a"), { op: "put", list: "bellRead", key: "t", at: AT, value: "1" }],
      { op: "readAll", at: AT },
    );
    expect(ops).toEqual([put("a"), { op: "readAll", at: AT }]);
  });
});

describe("parseInboxOps", () => {
  it("keeps well-formed saved changes and drops the rest", () => {
    expect(
      parseInboxOps([
        put("a"),
        { op: "put", list: "nope", key: "a", at: AT },
        { op: "remove", list: "bellRead", key: "t" },
        { op: "readAll" },
        null,
        "text",
      ]),
    ).toEqual([put("a"), { op: "remove", list: "bellRead", key: "t" }]);
    expect(parseInboxOps("not a list")).toEqual([]);
  });
});

describe("legacyInboxOps", () => {
  it("turns what a device kept to itself into changes for the server", () => {
    const ops = legacyInboxOps(
      {
        notNow: ["task|1"],
        suggestionsAside: ["s1:abc"],
        voiceAsksDone: [12],
        bellRead: [{ key: "thread-1", signature: "run-1:ready:x" }],
      },
      AT,
    );
    const state = applyInboxOps(DEFAULT_INBOX_STATE, ops, NOW);
    expect(state).toEqual({
      notNow: [{ key: "task|1", at: AT }],
      suggestionsAside: [{ key: "s1:abc", at: AT }],
      voiceAsksDone: [{ key: "12", at: AT }],
      bellRead: [{ key: "thread-1", at: AT, value: shortHash("run-1:ready:x") }],
      bellReadBefore: null,
    });
  });
});

describe("thread bell identity migration", () => {
  it.each(["approval", "input"])(
    "retains legacy %s reads only for requests already present",
    (status) => {
      const base = { runId: "run", runAt: "2026-11-10T10:00:00.000Z", status };
      const legacy = threadBellIdentity(base);
      expect(legacy.signature).toBe(`run:${status}:${base.runAt}`);
      const state = applyInboxOps(
        DEFAULT_INBOX_STATE,
        legacyInboxOps(
          {
            bellRead: [{ key: "thread", signature: legacy.signature }],
          },
          AT,
        ),
        NOW,
      );
      const a = threadBellIdentity({ ...base, request: { id: "A", at: AT } });
      const b = threadBellIdentity({
        ...base,
        request: { id: "B", at: "2026-11-10T11:01:00.000Z" },
      });
      expect(isBellEntryRead(state, { key: "thread", ...a })).toBe(true);
      expect(isBellEntryRead(state, { key: "thread", ...b })).toBe(false);
      expect(isBellEntryRead(state, { key: "other-thread", ...a })).toBe(false);
      expect(
        threadBellIdentity({ ...base, status: "ready", request: { id: "A", at: AT } }).signature,
      ).toBe(`run:ready:${base.runAt}`);
    },
  );
});
