import { describe, it, expect } from "vite-plus/test";
import type { VoiceDirectorAgendaItem as Entry } from "@t3tools/contracts";
import { resolveCallFocus, type CallFocus } from "./directorFocus.ts";
const card = (id: string, title: string): Entry => ({
  id,
  title,
  kind: "externalInbox",
  urgent: false,
  detail: "Can we share the gallery?",
  action: { kind: "open_today", label: "Open Client Reply", itemId: id },
});
const a = card("externalInbox:a", "Robin: Amanda");
const b = card("externalInbox:b", "Robin: Bella");
function conversation() {
  const focus: CallFocus = { current: a.id, previous: null, choices: [] };
  return (text: string, items: Entry[] = [a, b]) =>
    resolveCallFocus(text, items, focus, [a.id, b.id]);
}
describe("conversational workspace focus", () => {
  it("shows a named question, opens that exact card even after reordering, and returns", () => {
    const say = conversation();
    const detail = say("What happened with Bella?");
    expect(detail?.speech).toContain("Can we share");
    expect(detail?.actions[0]).toMatchObject({ itemId: b.id, autoOpen: false });
    expect(say("Could you pull that up?", [b, a])?.actions[0]).toMatchObject({
      itemId: b.id,
      autoOpen: true,
    });
    expect(say("Go back")?.actions[0]?.itemId).toBe(a.id);
  });
  it("asks when two clients match and preserves both choices for comparison", () => {
    const say = conversation();
    expect(say("Show me Robin")?.speech).toBe("Do you mean Amanda or Bella?");
    expect(say("Open it")?.actions.some((action) => action.autoOpen)).toBe(false);
    expect(say("Compare those", [b, a])?.actions.map((action) => action.itemId)).toEqual([
      a.id,
      b.id,
    ]);
    expect(say("The second one", [b, a])?.actions[0]).toMatchObject({
      itemId: b.id,
      autoOpen: true,
    });
  });
  it("says who asked by the name in the title, and in plain words when there is none", () => {
    const say = conversation();
    expect(say("What happened with Bella?")?.speech).toContain("Robin’s question about Bella");
    const plain = [
      card("externalInbox:a", "Client Questions: Amanda"),
      card("externalInbox:b", "Client Questions: Bella"),
    ];
    expect(say("What happened with Bella?", plain)?.speech).toContain(
      "Client question about Bella",
    );
    expect(say("Show me the client questions", plain)?.speech).toBe("Do you mean Amanda or Bella?");
  });
  it("opens a card by the name its questions are filed under", () => {
    const say = (items: Entry[]) => conversation()("Open Robin's question", items);
    expect(say([a, card("externalInbox:b", "Client Questions: Bella")])?.actions[0]).toMatchObject({
      itemId: a.id,
      autoOpen: true,
    });
    expect(say([a, b])?.speech).toBe("Do you mean Amanda or Bella?");
    expect(say([a, b])?.actions.some((action) => action.autoOpen)).toBe(false);
  });
  it("distinguishes asking about the next item from asking to open it", () => {
    const say = conversation();
    const newer = card("externalInbox:c", "Robin: Cara");
    expect(say("And what about the next one?", [newer, a, b])?.actions[0]).toMatchObject({
      itemId: b.id,
      autoOpen: false,
    });
    expect(say("Okay, could you please show me that one?")?.actions[0]).toMatchObject({
      itemId: b.id,
      autoOpen: true,
    });
    expect(say("What's next?", [newer, a, b])?.tool).toBe("clarify_focus");
    expect(conversation()("Show me the next one", [newer, a])?.actions).toEqual([]);
    expect(conversation()("Show me the next one", [b, a])?.actions[0]).toMatchObject({
      itemId: b.id,
      autoOpen: true,
    });
  });

  it("doesn't silently substitute a different card after resolution", () => {
    const say = conversation();
    expect(say("Open the second one", [a])?.actions).toEqual([]);
    expect(say("Open that", [b])?.actions).toEqual([]);
    expect(say("Don't open Amanda")).toBeNull();
    expect(say("Approve it")).toBeNull();
    expect(say("Yes")).toBeNull();
  });
});
