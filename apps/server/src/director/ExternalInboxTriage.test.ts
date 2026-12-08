import type { DirectorWaitingExternalQuestion } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { externalDismissSiblingIds, triageExternalQuestions } from "./ExternalInboxTriage.ts";

const question = (
  id: string,
  overrides: Partial<DirectorWaitingExternalQuestion> = {},
): DirectorWaitingExternalQuestion => ({
  id,
  lane: "inbox",
  question: `Question ${id}`,
  clientName: "Jamie Rivera",
  clientMessage: null,
  proposedReply: null,
  channel: "EMAIL",
  subject: null,
  urgent: false,
  portalUrl: `https://portal.example.test/inbox?q=${id}`,
  createdAt: "2026-12-05T12:00:00.000Z",
  ageMinutes: 10,
  ...overrides,
});

describe("triageExternalQuestions", () => {
  it("leaves a list without conversation ids or replies exactly as the portal sent it", () => {
    const input = [question("a", { urgent: true }), question("b"), question("c")];
    expect(triageExternalQuestions(input)).toEqual(input);
  });

  it("folds questions on one conversation into the newest, keeping the others to close", () => {
    const result = triageExternalQuestions([
      question("old", {
        conversationId: "conv-1",
        urgent: true,
        createdAt: "2026-12-04T09:00:00.000Z",
        ageMinutes: 1500,
        reasons: ["holding_reply"],
      }),
      question("other", { conversationId: "conv-2" }),
      question("new", {
        conversationId: "conv-1",
        createdAt: "2026-12-05T11:00:00.000Z",
        ageMinutes: 60,
        reasons: ["pricing"],
        collapsedCount: 2,
        collapsedQuestionIds: ["older-portal-dup"],
      }),
    ]);
    expect(result.map((card) => card.id)).toEqual(["new", "other"]);
    const merged = result[0]!;
    expect(merged.collapsedQuestionIds).toEqual(["older-portal-dup", "old"]);
    expect(merged.collapsedCount).toBe(3);
    expect(merged.urgent).toBe(true);
    expect(merged.ageMinutes).toBe(1500);
    expect(merged.reasons).toEqual(["holding_reply", "pricing"]);
  });

  it("keeps the portal's own fold when each conversation appears once", () => {
    const portalFolded = question("q", {
      conversationId: "conv-1",
      collapsedCount: 3,
      collapsedQuestionIds: ["q2", "q3"],
    });
    expect(triageExternalQuestions([portalFolded])).toEqual([portalFolded]);
  });

  it("moves already-replied questions below waiting ones and drops their urgency", () => {
    const replied = question("replied", {
      urgent: true,
      repliedSinceAsked: { at: "2026-12-05T12:30:00.000Z", by: "Team Inbox" },
    });
    const result = triageExternalQuestions([replied, question("waiting"), question("later")]);
    expect(result.map((card) => card.id)).toEqual(["waiting", "later", "replied"]);
    expect(result[2]!.urgent).toBe(false);
    expect(result[2]!.repliedSinceAsked?.by).toBe("Team Inbox");
  });

  it("treats a missing or null repliedSinceAsked as still waiting", () => {
    const input = [question("a", { urgent: true, repliedSinceAsked: null }), question("b")];
    expect(triageExternalQuestions(input)).toEqual(input);
  });

  it("judges a folded card by its newest question's reply state", () => {
    const result = triageExternalQuestions([
      question("old", {
        conversationId: "conv-1",
        createdAt: "2026-12-04T09:00:00.000Z",
        repliedSinceAsked: { at: "2026-12-04T10:00:00.000Z", by: "Team" },
      }),
      question("new", { conversationId: "conv-1", urgent: true }),
      question("other"),
    ]);
    expect(result.map((card) => card.id)).toEqual(["new", "other"]);
    expect(result[0]!.urgent).toBe(true);
    expect(result[0]!.repliedSinceAsked).toBeUndefined();
  });

  it("keeps a portal-folded card urgent when the attached reply predates its newest question", () => {
    // Q1 Monday, a reply Tuesday, the client writes again Wednesday and Q2 opens urgent. The portal
    // shows Q2 with Tuesday's reply attached: that reply does not answer Q2.
    const q2 = question("q2", {
      conversationId: "conv-1",
      urgent: true,
      createdAt: "2026-12-02T15:00:00.000Z",
      collapsedCount: 2,
      collapsedQuestionIds: ["q1"],
      repliedSinceAsked: { at: "2026-12-01T10:00:00.000Z", by: "Team Inbox" },
    });
    const result = triageExternalQuestions([q2, question("waiting")]);
    expect(result.map((card) => card.id)).toEqual(["q2", "waiting"]);
    expect(result[0]!.urgent).toBe(true);
    expect(result[0]!.repliedSinceAsked).toBeNull();
    expect(result[0]!.collapsedQuestionIds).toEqual(["q1"]);
  });

  it("does not count a reply at the same moment as the question as a reply to it", () => {
    const result = triageExternalQuestions([
      question("same", {
        urgent: true,
        repliedSinceAsked: { at: "2026-12-05T12:00:00.000Z", by: "Team Inbox" },
      }),
    ]);
    expect(result[0]!.urgent).toBe(true);
    expect(result[0]!.repliedSinceAsked).toBeNull();
  });

  it("treats an unparseable reply time as not replied", () => {
    const result = triageExternalQuestions([
      question("bad", { urgent: true, repliedSinceAsked: { at: "not a date", by: "Team Inbox" } }),
      question("waiting"),
    ]);
    expect(result.map((card) => card.id)).toEqual(["bad", "waiting"]);
    expect(result[0]!.urgent).toBe(true);
    expect(result[0]!.repliedSinceAsked).toBeNull();
  });
});

describe("externalDismissSiblingIds", () => {
  const folded = (repliedAt: string | null) =>
    question("q2", {
      createdAt: "2026-12-02T15:00:00.000Z",
      collapsedCount: 3,
      collapsedQuestionIds: ["q1", "q0", "q2"],
      ...(repliedAt ? { repliedSinceAsked: { at: repliedAt, by: "Team Inbox" } } : {}),
    });

  it("closes the folded questions when someone replied after the newest one", () => {
    expect(externalDismissSiblingIds(folded("2026-12-02T16:00:00.000Z"))).toEqual(["q1", "q0"]);
  });

  it("closes the shown question only when nobody replied after it", () => {
    expect(externalDismissSiblingIds(folded(null))).toEqual([]);
    expect(externalDismissSiblingIds(folded("2026-12-01T10:00:00.000Z"))).toEqual([]);
    expect(externalDismissSiblingIds(undefined)).toEqual([]);
  });
});
