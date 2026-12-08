import {
  ThreadId,
  type DirectorEvent,
  type DirectorItemId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import {
  DIRECTOR_NOT_NOW_MS,
  directorClosedKey,
  directorNotNowKey,
  suggestionKey,
} from "@t3tools/shared/director2Board";
import { makeBoard, makeItem } from "@t3tools/shared/director2Fixtures";
import { describe, expect, it } from "vite-plus/test";

import {
  ageWords,
  agentNames,
  hasDirector,
  itemActions,
  itemWhen,
  suggestionState,
  todayCounts,
  todayActivity,
} from "./director.logic";

const NOW = Date.parse("2026-10-30T10:00:00.000Z");
const itemId = (id: string) => id as DirectorItemId;

const target = (capable: boolean | undefined, enabled: boolean | undefined) => ({
  serverConfig: {
    environment: { capabilities: capable === undefined ? {} : { director2Settings: capable } },
    settings: enabled === undefined ? {} : { director2: { enabled } },
  },
});

describe("hasDirector", () => {
  it("shows the Director only for a server that knows the switches and has it on", () => {
    expect(hasDirector(target(true, true))).toBe(true);
    expect(hasDirector(target(true, false))).toBe(false);
    expect(hasDirector(target(undefined, true))).toBe(false);
    expect(hasDirector(target(true, undefined))).toBe(false);
  });
});

describe("itemWhen", () => {
  it("says how long running work has run", () => {
    expect(
      itemWhen(makeItem({ state: "running", startedAt: "2026-10-30T09:15:00.000Z" }), NOW),
    ).toBe("Working for 45 minutes");
    expect(
      itemWhen(makeItem({ state: "running", startedAt: "2026-10-30T09:59:40.000Z" }), NOW),
    ).toBe("Just started");
  });

  it("says why queued work waits", () => {
    expect(itemWhen(makeItem({ state: "queued", holdReason: "lane_paused" }), NOW)).toBe(
      "Its agent is paused",
    );
    expect(itemWhen(makeItem({ state: "queued" }), NOW)).toBe("Up next");
  });

  it("says the state and when it changed for everything else", () => {
    expect(itemWhen(makeItem({ state: "needs_owner" }), NOW)).toBe("Needs you · 1 hour ago");
    expect(ageWords("not a time", NOW)).toBeNull();
  });
});

describe("itemActions", () => {
  it("offers Do It and Not Now on a suggestion, Bring Back once it is put aside", () => {
    const item = makeItem({ state: "queued" });
    expect(itemActions(item, { aside: false })).toEqual(["do-it", "not-now", "reassign", "cancel"]);
    expect(itemActions(item, { aside: true })).toEqual(["bring-back", "reassign", "cancel"]);
  });

  it("answers a question in place and never offers a bare Cancel beside the answers", () => {
    expect(
      itemActions(makeItem({ state: "needs_owner", threadId: ThreadId.make("t-1") }), null),
    ).toEqual(["answer", "reassign", "open"]);
  });

  it("offers Retry on failed work and nothing that changes finished work", () => {
    expect(itemActions(makeItem({ state: "failed" }), null)).toEqual(["retry"]);
    expect(itemActions(makeItem({ state: "done", threadId: ThreadId.make("t-1") }), null)).toEqual([
      "open",
    ]);
  });
});

describe("todayCounts", () => {
  const event = (sequence: number, at: string) =>
    ({
      sequence,
      at,
      kind: "voice.needs_screen",
      actor: "voice",
      itemId: null,
      initiativeId: null,
      laneAgentId: null,
      summary: "Pay the invoice",
      detail: null,
    }) as DirectorEvent;
  const suggestion = makeItem({ id: itemId("s"), state: "queued" });
  const board = makeBoard({
    mode: "shadow",
    items: [
      suggestion,
      makeItem({ id: itemId("q"), state: "needs_owner" }),
      makeItem({ id: itemId("r"), state: "running", startedAt: "2026-10-30T09:00:00.000Z" }),
      makeItem({ id: itemId("d"), state: "done" }),
    ],
    recentEvents: [event(1, "2026-10-30T09:30:00.000Z"), event(2, "2026-10-28T09:30:00.000Z")],
  });

  it("counts questions, waiting suggestions and recent voice asks, and who is at work", () => {
    expect(todayCounts(board, new Set(), new Set(), NOW)).toEqual({ needsYou: 3, atWork: 1 });
  });

  it("leaves out suggestions put aside and voice asks marked done", () => {
    expect(todayCounts(board, new Set([suggestionKey(suggestion)]), new Set([1]), NOW)).toEqual({
      needsYou: 1,
      atWork: 1,
    });
  });

  it("leaves out stopped work closed with Close, until it stops again", () => {
    const failed = makeItem({
      id: itemId("f"),
      state: "failed",
      revision: 3,
      updatedAt: "2026-10-30T09:00:00.000Z",
    });
    const withStopped = makeBoard({ ...board, items: [...board.items, failed] });
    expect(todayCounts(withStopped, new Set(), new Set(), NOW).needsYou).toBe(4);
    const closed = [{ key: directorClosedKey(failed), at: failed.updatedAt }];
    expect(todayCounts(withStopped, new Set(), new Set(), NOW, closed).needsYou).toBe(3);
    const again = makeBoard({ ...board, items: [...board.items, { ...failed, revision: 4 }] });
    expect(todayCounts(again, new Set(), new Set(), NOW, closed).needsYou).toBe(4);
  });

  it("counts Director-handled failures only under Running and restores a snoozed question after three days", () => {
    const handling = makeItem({
      id: itemId("handled"),
      state: "failed",
      handlingReason: "final_failure",
    });
    const question = makeItem({ id: itemId("question"), state: "needs_owner" });
    const live = makeBoard({ items: [handling, question] });
    const snooze = [{ key: directorNotNowKey(question.id), at: new Date(NOW).toISOString() }];
    expect(todayCounts(live, new Set(), new Set(), NOW, snooze)).toEqual({
      needsYou: 0,
      atWork: 1,
    });
    expect(
      todayCounts(live, new Set(), new Set(), NOW + DIRECTOR_NOT_NOW_MS, snooze).needsYou,
    ).toBe(1);
    const closed = [{ key: directorClosedKey(handling), at: new Date(NOW).toISOString() }];
    expect(todayActivity(live, NOW, closed)).toEqual({
      running: [],
      done: [],
      later: [{ key: closed[0]!.key, title: handling.title }],
    });
  });

  it("marks a suggestion's card as put aside in Work", () => {
    const key = suggestionKey(suggestion);
    expect(suggestionState(suggestion, board, new Set([key]), key)).toEqual({ aside: true });
    expect(suggestionState(suggestion, { mode: "live" }, new Set(), key)).toBeNull();
  });
});

describe("agentNames", () => {
  it("names agents by id", () => {
    const agent = { profile: { id: "agent-desk", name: " Desk " } } as unknown as WorkspaceAgent;
    expect(agentNames([agent]).get("agent-desk")).toBe("Desk");
  });
});
