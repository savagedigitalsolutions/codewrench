import {
  type VoiceDirectorReply,
  type VoiceDirectorAgendaItem,
  type DirectorItemId,
} from "@t3tools/contracts";
import { makeItem } from "@t3tools/shared/director2Fixtures";
import { describe, expect, it } from "vite-plus/test";
import {
  conversationReply,
  decisionBrief,
  decisionTarget,
  directorUtterance,
  greetCaller,
  recapDetails,
  requestedCard,
} from "./directorConversation";
import type { MobileDirectorTranscriptLine } from "./mobileDirectorCallContext";

const item: VoiceDirectorAgendaItem = {
  kind: "question",
  title: "Launch timing",
  detail: "Wait for testing?",
  id: "launch",
  urgent: true,
  action: { kind: "open_item", label: "Open Decision Card", itemId: "launch" },
};
const other: VoiceDirectorAgendaItem = {
  ...item,
  id: "other",
  title: "Final review",
  action: { ...item.action, itemId: "other" },
};
const reply: VoiceDirectorReply = {
  handled: true,
  tool: null,
  screen: null,
  agenda: [item, other],
  speech: "Welcome",
  pending: false,
  directorName: "Director",
  directorThreadId: null,
};
const greeting = greetCaller(reply, "Sam Lee");
const step = conversationReply({
  ...reply,
  tool: "screen_walkthrough",
  triage: { item, index: 1, total: 2 },
});
describe("Director conversation", () => {
  it("greets the signed-in caller and presents one decision without navigating", () => {
    expect(greeting.speech).toContain("Hey Sam, how can I help you today?");
    expect(greeting.speech).toContain("two items");
    expect(greeting.actions).toEqual([item.action]);
    expect(greetCaller({ ...reply, agenda: [] }, "person@example.org").speech).not.toContain(
      "example",
    );
    expect(greetCaller({ ...reply, agenda: [] }, "Éva Name").speech).toContain("Hey Éva");
    expect(greetCaller({ ...reply, agenda: undefined }).speech).toBe("Welcome");
  });
  it("says who a client question came from by the name in its title", () => {
    const first = (title: string) =>
      greetCaller({ ...reply, agenda: [{ ...item, kind: "externalInbox", title }] }).speech;
    expect(first("Robin: Lee Wedding")).toContain("Robin’s question about Lee Wedding");
    expect(first("Client Questions: Lee Wedding")).toContain("Client question about Lee Wedding");
  });
  it("routes spoken agenda replies to the server walkthrough, not a new action", () => {
    for (const text of [
      "Yeah, please.",
      "What's on my agenda today?",
      "What needs to be resolved?",
      "Talk me through it",
    ]) {
      expect(directorUtterance(text, greeting, true)).toBe("Walk me through what's open");
    }
    expect(directorUtterance("yes", step, false)).toBe("yes");
    expect(directorUtterance("What else?", step, false)).toBe("Next item");
    expect(step.speech).toContain(item.detail);
    expect(step.actions).toEqual([item.action]);
    expect(requestedCard("Could you pull that up?", step)).toBeNull();
    expect(requestedCard("Open it", { ...step, agenda: [] })).toBe(item.action);
    expect(directorUtterance("Talk me through it", { ...step, tool: "agenda_detail" }, false)).toBe(
      "Talk me through it",
    );
    expect(requestedCard("Don't open it", step)).toBeNull();
    expect(requestedCard("Open it", { ...step, actions: [item.action, other.action] })).toBeNull();
    expect(
      decisionTarget({ kind: "open_today", itemId: "externalInbox:34", label: "Review" }),
    ).toBe("externalInbox:34");
  });
  it("preserves hard stops, failed sessions and pending confirmations", () => {
    for (const value of [
      { ...step, pending: true },
      { ...step, screen: { title: "Review", detail: "On screen only" } },
    ]) {
      expect(conversationReply(value)).toBe(value);
      expect(greetCaller(value)).toBe(value);
      expect(directorUtterance("yes", value, true)).toBe("yes");
      expect(requestedCard("Open it", value)).toBeNull();
      expect(decisionBrief("What did you check?", value, { items: [] })).toBeNull();
    }
    expect(conversationReply({ ...step, handled: false, speech: "Disconnected" }).speech).toBe(
      "Disconnected",
    );
  });
  it("never guesses between matching titles or opens a card on mention alone", () => {
    const response = {
      ...reply,
      tool: "conversational_answer",
      speech: "I would start with Launch timing.",
    };
    expect(conversationReply(response).actions).toEqual([item.action]);
    expect(
      conversationReply({ ...response, agenda: [item, { ...other, title: item.title }] }).actions,
    ).toBeUndefined();
  });
  it("reads only the current decision's notes, and distinguishes missing evidence", () => {
    const current = makeItem({
      id: "launch" as DirectorItemId,
      state: "needs_owner",
      directorRecommendation: "Delay one day.",
      directorChecked: "Test pending.",
    });
    const board = { items: [current] };
    const brief = decisionBrief("What do you recommend?", step, board);
    expect(brief?.speech).toContain("Delay one day.");
    expect(brief?.speech).toContain("Test pending.");
    expect(brief?.actions?.[0]?.autoOpen).toBe(false);
    expect(
      decisionBrief("What did you check?", step, { items: [{ ...current, directorChecked: null }] })
        ?.speech,
    ).toContain("don't have verification");
    expect(
      decisionBrief("What did you check?", step, { items: [{ ...current, state: "done" }] }),
    ).toBeNull();
    expect(decisionBrief("Approve it", step, board)).toBeNull();
    const detailed = decisionBrief("What do you recommend?", step, {
      items: [{ ...current, directorChecked: "Test log. ".repeat(80) }],
    });
    expect(detailed?.speech).toContain("Delay one day.");
    expect(detailed?.speech).toContain("full verification notes");
    expect(detailed?.speech).not.toContain("Test log");
  });
  it("keeps topics and unanswered readbacks separate, dropping cleared items and notifications", () => {
    const line: MobileDirectorTranscriptLine = {
      id: "1",
      who: "Director",
      text: "Welcome",
      createdAt: 0,
    };
    const user = { ...line, who: "You" as const, text: "Talk me through it" };
    const lines = [
      line,
      user,
      { ...line, text: item.detail, topic: item.title, actions: [item.action] },
      user,
      { ...line, text: "Pause work?", pending: true },
      { ...line, text: "Another task finished", notice: true },
    ];
    expect(recapDetails(lines, { ...reply, pending: true })).toEqual({
      highlights: [item.title],
      followUps: [item.title],
      unconfirmed: "Pause work?",
    });
    expect(recapDetails(lines, { ...reply, agenda: [other] })).toEqual({
      highlights: [item.title],
      followUps: [],
      unconfirmed: undefined,
    });
  });
});
