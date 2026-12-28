import {
  type DirectorBoard,
  DirectorItemId,
  ThreadId,
  type VoiceDirectorAgendaItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  agendaOfCall,
  askedAsMe,
  buildCallStartGreeting,
  newestFirst,
  parseScreenOpenIntent,
  parseTriageCommand,
  withSharedBrowser,
} from "./voiceDirectorStage.ts";

const open = (
  text: string,
  options: { readonly on?: boolean; readonly item?: { threadId?: string; spec?: string } } = {},
) =>
  parseScreenOpenIntent({
    text,
    board: {
      items: options.item
        ? [{ id: "item-1", title: "Proposal page", question: null, spec: "", ...options.item }]
        : [],
    } as unknown as DirectorBoard,
    approvals: [],
    agenda: [],
    lastReferencedItemId: options.item ? ("item-1" as DirectorItemId) : null,
    directorThreadId: "thread-director",
    sharedBrowserEnabled: options.on ?? true,
  });
const opensShared = (text: string, options?: Parameters<typeof open>[1]) =>
  open(text, options)?.actions[0]?.computerId === "shared-browser";

describe("opening the shared browser by voice", () => {
  it.each([
    "open the shared browser",
    "Open up the shared browser, please.",
    "okay, can you show me the shared browser",
    "Are you able to open up a shared browser?",
    "let me see the shared browser",
    "I’d like to see the shared browser",
    "pull up the shared browser on my phone",
    "show me what's open in the shared browser",
    "open the shared browser so I can see it",
    "open the browser",
    "show me the browser now",
  ])("opens it for %s", (text) => {
    expect(opensShared(text)).toBe(true);
    expect(open(text)?.speech).toBe("Opening the shared browser on your screen now.");
  });

  it("says when the rest of the request was not done", () => {
    const opened = open("open the shared browser and go to our website");
    expect(opened?.actions[0]?.computerId).toBe("shared-browser");
    expect(opened?.speech).toContain("I haven't done the rest");
  });

  it.each([
    "have an agent open the portal in the shared browser",
    "don't open the shared browser",
    "did you open the shared browser",
    "close the shared browser",
    "is the shared browser on",
    "open the browser preview",
    "open the website",
  ])("does not open it for %s", (text) => {
    expect(opensShared(text)).toBe(false);
  });

  it("keeps the browser of the item being talked about", () => {
    expect(opensShared("open the browser", { item: { threadId: "thread-1" } })).toBe(false);
    expect(opensShared("open the browser", { item: { spec: "https://example.com/a" } })).toBe(
      false,
    );
    expect(opensShared("open the browser", { item: {} })).toBe(true);
    expect(opensShared("open the shared browser", { item: { threadId: "thread-1" } })).toBe(true);
  });

  it("opens nothing while it is switched off, and leaves the plain browser as it was", () => {
    const off = open("open the shared browser", { on: false });
    expect(off?.actions).toEqual([]);
    expect(off?.speech).toContain("switched off");
    expect(open("open the browser", { on: false })?.actions[0]?.threadId).toBe("thread-director");
  });

  it("gives the model's shared browser action a screen to open", () => {
    const action = { kind: "open_visual", label: "Open the Shared Browser" } as const;
    expect(withSharedBrowser(action, true, "thread-director")).toMatchObject({
      computerId: "shared-browser",
      threadId: "thread-director",
      autoOpen: false,
    });
    expect(withSharedBrowser(action, false, null)).toBe(action);
    for (const other of [
      { ...action, url: "https://example.com" },
      { ...action, threadId: ThreadId.make("thread-1") },
      { ...action, itemId: DirectorItemId.make("item-1") },
    ]) {
      expect(withSharedBrowser(other, true, "thread-director")).toBe(other);
    }
  });
});

describe("where it is shown and what waits", () => {
  it.each([
    "open it on my phone",
    "Open it on my computer, please.",
    "show me that on the laptop",
    "pull it up on my iPad now",
    "open that up on this screen",
  ])("opens the item being talked about for: %s", (text) => {
    const resolved = parseScreenOpenIntent({
      text,
      board: {
        items: [{ id: "item-1", title: "Proposal page", spec: "" }],
      } as unknown as DirectorBoard,
      approvals: [],
      agenda: [
        {
          id: "item-1",
          kind: "question",
          title: "Proposal page",
          detail: "",
          urgent: false,
          action: { kind: "open_item", label: "Open", itemId: "item-1" },
        } as unknown as VoiceDirectorAgendaItem,
      ],
      lastReferencedItemId: "item-1" as DirectorItemId,
      directorThreadId: "thread-director",
      sharedBrowserEnabled: true,
    });
    expect(resolved?.actions[0]?.itemId).toBe("item-1");
  });

  it("leaves how something looks on a phone to the model", () => {
    expect(open("show me how the proposal page looks on a phone")).toBeNull();
  });

  it.each([
    "Walk me through the pending approvals",
    "What is waiting for my approval?",
    "Walk me through everything that's pending",
    "What's waiting for me to approve?",
  ])("starts going through what waits for: %s", (text) => {
    expect(parseTriageCommand(text, false)).toBe("start");
  });

  it("takes the owner's own name for them, and only when it is known", () => {
    expect(askedAsMe("What needs Sam?", "Sam Lee")).toBe("What needs me?");
    expect(askedAsMe("what needs sam's attention", "Sam")).toBe("what needs my attention");
    expect(askedAsMe("What needs Jean-Luc today?", "Jean-Luc")).toBe("What needs me today?");
    expect(askedAsMe("What needs A+?", "A+")).toBe("What needs me?");
    for (const said of ["What needs Samantha?", "What needs Robin?", "Ask Sam what it needs"])
      expect(askedAsMe(said, "Sam")).toBe(said);
    for (const owner of [null, undefined, " "])
      expect(askedAsMe("What needs Sam?", owner)).toBe("What needs Sam?");
    expect(parseTriageCommand(askedAsMe("What needs Sam?", "Sam"), false)).toBe("start");
    expect(parseTriageCommand("What needs Sam?", false)).toBeNull();
  });

  it("does not for something about one approval", () => {
    expect(parseTriageCommand("Walk me through the approval email for Kim", false)).toBeNull();
  });
});

describe("how a call opens after an earlier one", () => {
  const entry = (id: string, patch: Partial<VoiceDirectorAgendaItem> = {}) =>
    ({
      id,
      kind: "question",
      title: `${id} page`,
      detail: `Is the ${id} page finished?`,
      urgent: false,
      action: { kind: "open_item", label: "Open", itemId: id },
      ...patch,
    }) as unknown as VoiceDirectorAgendaItem;
  const board = { items: [], paused: false } as unknown as DirectorBoard;
  const opens = (
    agenda: ReadonlyArray<VoiceDirectorAgendaItem>,
    before: ReadonlyArray<VoiceDirectorAgendaItem> | null,
    topicId: string | null = null,
  ) => {
    const last = before && agendaOfCall(before);
    return buildCallStartGreeting(
      "Director",
      board,
      newestFirst(agenda, topicId, last),
      topicId,
      undefined,
      last,
    );
  };
  const gallery = entry("Gallery");
  const booking = entry("Booking");

  it("leads with the first thing that waits when there was no earlier call", () => {
    expect(opens([gallery, booking], null)).toBe(
      "Hey, Director here. First up, Gallery page. Is the Gallery page finished? Want me to open it?",
    );
  });

  it("does not read the same headline again", () => {
    expect(opens([gallery], [gallery])).toBe(
      "Hey, Director here. Nothing new since we last spoke. Gallery page is still waiting for you. Want me to open it?",
    );
    expect(opens([gallery, booking], [gallery, booking])).toContain(
      "2 things still wait for you, starting with Gallery page.",
    );
  });

  it("leads with what is new, and names something urgent that still waits", () => {
    expect(opens([gallery, booking], [gallery])).toContain("First up, Booking page.");
    const urgent = entry("Gallery", { urgent: true });
    expect(opens([urgent, booking], [urgent])).toContain(
      "Gallery page is still waiting. New since we last spoke: Booking page.",
    );
    // The same item with a new kind of question is news.
    expect(opens([entry("Gallery", { kind: "pr" })], [gallery])).toContain(
      "First up, Gallery page.",
    );
  });

  it("stays with what the call was opened about", () => {
    expect(opens([gallery, booking], [gallery], "Gallery")).toContain("First up, Gallery page.");
  });
});
