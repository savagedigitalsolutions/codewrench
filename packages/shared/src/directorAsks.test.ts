import type { DirectorItemId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { makeBoard, makeItem } from "./director2Fixtures.ts";
import { diffDirectorAsks, directorAsks, parseDirectorAsksSeen } from "./directorAsks.ts";

const itemId = (id: string) => id as DirectorItemId;
const ask = makeItem({
  id: itemId("ask"),
  state: "needs_owner",
  title: "Send October invoices",
  question: "Send the invoice to Jo now?",
  threadId: "thread-1" as ThreadId,
});
const allow = makeItem({
  id: itemId("allow"),
  state: "needs_owner",
  questionKind: "allow",
  question: "Delete the old folder?",
  updatedAt: "2026-10-30T10:00:00.000Z",
});

describe("directorAsks", () => {
  it("makes one short alert per question, and none for work that is not waiting", () => {
    const asks = directorAsks(
      makeBoard({ items: [ask, allow, makeItem({ id: itemId("run"), state: "running" })] }),
    );
    expect(asks).toMatchObject([
      {
        itemId: "ask",
        title: "Director asks",
        subtitle: "Send October invoices",
        body: "Send the invoice to Jo now?",
        threadId: "thread-1",
      },
      { itemId: "allow", title: "Director needs your OK", body: "Delete the old folder?" },
    ]);
  });

  it("falls back to the item's title and keeps a long question short", () => {
    const [untitled, long] = directorAsks(
      makeBoard({
        items: [
          { ...ask, question: null },
          { ...allow, question: `Why ${"very ".repeat(100)}long?` },
        ],
      }),
    );
    expect(untitled).toMatchObject({ body: "Send October invoices", subtitle: null });
    expect(long!.body.length).toBeLessThanOrEqual(180);
    expect(long!.body.endsWith("…")).toBe(true);
  });
});

describe("diffDirectorAsks", () => {
  const board = makeBoard({ items: [ask] });
  const asks = directorAsks(board);

  it("only takes note the first time, so switching it on alerts for nothing already open", () => {
    expect(diffDirectorAsks(null, asks)).toEqual({ send: [], seen: [asks[0]!.key] });
  });

  it("sends a new question once", () => {
    const first = diffDirectorAsks([], asks);
    expect(first.send.map((entry) => entry.itemId)).toEqual(["ask"]);
    expect(diffDirectorAsks(first.seen, asks).send).toEqual([]);
  });

  it("after a restart sends only what appeared while the server was down", () => {
    const saved = parseDirectorAsksSeen(JSON.stringify({ version: 1, seen: [asks[0]!.key] }));
    const afterRestart = directorAsks(makeBoard({ items: [ask, allow] }));
    expect(diffDirectorAsks(saved, afterRestart).send.map((entry) => entry.itemId)).toEqual([
      "allow",
    ]);
  });

  it("sends nothing for an answered question, and sends it again if it is asked again", () => {
    const answered = diffDirectorAsks([asks[0]!.key], directorAsks(makeBoard({ items: [] })));
    expect(answered).toEqual({ send: [], seen: [] });
    expect(diffDirectorAsks(answered.seen, asks).send).toHaveLength(1);
  });

  it("treats a different question on the same item as new", () => {
    const changed = directorAsks(
      makeBoard({ items: [{ ...ask, question: "Send it to Sam instead?" }] }),
    );
    expect(diffDirectorAsks([asks[0]!.key], changed).send).toHaveLength(1);
  });
});

describe("parseDirectorAsksSeen", () => {
  it("reads the saved keys, and treats a missing or broken file as never seen", () => {
    expect(parseDirectorAsksSeen('{"version":1,"seen":["a",2,"b"]}')).toEqual(["a", "b"]);
    expect(parseDirectorAsksSeen(null)).toBeNull();
    expect(parseDirectorAsksSeen("{broken")).toBeNull();
    expect(parseDirectorAsksSeen("{}")).toBeNull();
  });
});

describe("directorAsks with Team Inbox questions", () => {
  it("emits stable keys for open Team Inbox questions so urgent ones push once", () => {
    const board = makeBoard({
      items: [],
      waitingOnYou: {
        pullRequests: null,
        externalQuestions: [
          {
            id: "rq-1",
            lane: "inbox",
            question: "Can we include raw footage for Michelle?",
            clientName: "Michelle Lee",
            clientMessage: "Do you include raw footage?",
            proposedReply: null,
            channel: "EMAIL",
            subject: "Raw footage",
            urgent: true,
            portalUrl: "https://portal.example.test/inbox?conversationId=conv-1",
            createdAt: "2026-11-29T18:00:00.000Z",
            ageMinutes: 5,
          },
        ],
        deferred: [],
        caps: { perScan: 3, perDay: 10, open: 10 },
        scannedAt: "2026-11-29T18:05:00.000Z",
      },
    });
    const asks = directorAsks(board);
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({
      key: "externalInbox:rq-1",
      itemId: "externalInbox:rq-1",
      title: "Team Inbox asks about Michelle Lee",
      subtitle: "EMAIL · Waiting on you",
      body: "Can we include raw footage for Michelle?",
      threadId: null,
    });
  });
});
