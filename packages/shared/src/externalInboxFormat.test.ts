import { describe, expect, it } from "vite-plus/test";

import {
  formatEscalationReason,
  formatExternalChannel,
  formatExternalQuestionPrompt,
  formatExternalReasons,
  formatExternalRepliedSince,
  formatExternalWaitAge,
  messageSpeakerLabel,
  externalAnswerConfirmation,
  externalAnswerScopeHint,
  externalRepliedSinceAsked,
} from "./externalInboxFormat.ts";

describe("externalInboxFormat", () => {
  it("formats wait ages and rejects missing or negative inputs", () => {
    expect(formatExternalWaitAge(null)).toBeNull();
    expect(formatExternalWaitAge(undefined)).toBeNull();
    expect(formatExternalWaitAge(-5)).toBeNull();
    expect(formatExternalWaitAge(0.4)).toBe("Under 1m");
    expect(formatExternalWaitAge(5)).toBe("5m");
    expect(formatExternalWaitAge(135)).toBe("2h");
    expect(formatExternalWaitAge(2880)).toBe("2d");
  });

  it("formats known and custom Team Inbox channels", () => {
    expect(formatExternalChannel(null)).toBeNull();
    expect(formatExternalChannel("  ")).toBeNull();
    expect(formatExternalChannel("SMS")).toBe("SMS");
    expect(formatExternalChannel("EMAIL")).toBe("Email");
    expect(formatExternalChannel("WHATSAPP")).toBe("WhatsApp");
    expect(formatExternalChannel("VOICE")).toBe("Phone");
    expect(formatExternalChannel("THE_KNOT")).toBe("The Knot");
    expect(formatExternalChannel("WEBCHAT")).toBe("Webchat");
  });

  it("formats and deduplicates escalation reasons", () => {
    expect(formatEscalationReason("holding_reply_already_sent")).toBe("Holding Reply Sent");
    expect(formatEscalationReason("consultation: zoom_configuration_unverified")).toBe(
      "Zoom Setup Unverified",
    );
    expect(formatExternalReasons(["deadline_change", "deadline_change", "vip_client"])).toEqual([
      "Deadline Change",
      "VIP Client",
    ]);
  });

  it("rewrites bare prompts and machine stubs into natural questions", () => {
    expect(formatExternalQuestionPrompt("the answer to their question", "Michelle Lee")).toBe(
      "What should Team Inbox tell Michelle Lee?",
    );
    expect(formatExternalQuestionPrompt("the date's availability", "Sam")).toBe(
      "Is Sam's requested date available?",
    );
    expect(formatExternalQuestionPrompt('Respond to Acme: "Can we delay?"', "Acme")).toBe(
      "How should Team Inbox reply to Acme's message below?",
    );
    expect(formatExternalQuestionPrompt("Can we confirm the studio address?", "Sam")).toBe(
      "Can we confirm the studio address?",
    );
  });

  it("labels conversation speakers consistently", () => {
    expect(messageSpeakerLabel("INBOUND", "CLIENT", "Michelle Lee")).toBe("Michelle Lee");
    expect(messageSpeakerLabel("OUTBOUND", "AI", "Michelle Lee")).toBe("Team Inbox");
    expect(messageSpeakerLabel("OUTBOUND", "HUMAN", "Michelle Lee")).toBe("Team");
    expect(messageSpeakerLabel("OUTBOUND", null, "Michelle Lee")).toBe("Outbound");
  });

  it("says when and by whom a client was already replied to", () => {
    const now = Date.parse("2026-12-05T12:00:00.000Z");
    expect(formatExternalRepliedSince(null, now)).toBeNull();
    expect(formatExternalRepliedSince(undefined, now)).toBeNull();
    expect(
      formatExternalRepliedSince({ at: "2026-12-05T10:00:00.000Z", by: "Team Inbox" }, now),
    ).toBe("Already Replied 2h Ago by Team Inbox");
    expect(formatExternalRepliedSince({ at: "2026-12-05T11:59:40.000Z", by: " " }, now)).toBe(
      "Already Replied Just Now",
    );
    expect(formatExternalRepliedSince({ at: "not a date", by: "Team" }, now)).toBe(
      "Already Replied by Team",
    );
  });

  it("describes both answer scopes plainly", () => {
    expect(externalAnswerScopeHint(false)).toContain("future clients");
    expect(externalAnswerScopeHint(true)).toContain("this client only");
    expect(externalAnswerConfirmation(false, true)).toContain("saved for future clients");
    expect(externalAnswerConfirmation(true)).toContain("this client only");
    // Only the portal's word that it kept a shared answer earns the "future clients" claim.
    for (const unknownOrNot of [false, null, undefined]) {
      expect(externalAnswerConfirmation(false, unknownOrNot)).toBe(
        "Answer sent. Team Inbox will redraft her reply from it.",
      );
    }
  });

  it("counts a reply only when it came after the shown question was asked", () => {
    const asked = "2026-12-02T15:00:00.000Z";
    const after = { at: "2026-12-02T16:00:00.000Z", by: "Team Inbox" };
    expect(externalRepliedSinceAsked({ createdAt: asked, repliedSinceAsked: after })).toBe(after);
    // Q1 Monday, reply Tuesday, Q2 Wednesday: Tuesday's reply does not answer Q2.
    expect(
      externalRepliedSinceAsked({
        createdAt: asked,
        repliedSinceAsked: { at: "2026-12-01T10:00:00.000Z", by: "Team Inbox" },
      }),
    ).toBeNull();
    expect(
      externalRepliedSinceAsked({
        createdAt: asked,
        repliedSinceAsked: { at: asked, by: "Team Inbox" },
      }),
    ).toBeNull();
    expect(
      externalRepliedSinceAsked({
        createdAt: asked,
        repliedSinceAsked: { at: "soon", by: "Team Inbox" },
      }),
    ).toBeNull();
    expect(externalRepliedSinceAsked({ createdAt: "bad", repliedSinceAsked: after })).toBeNull();
    expect(externalRepliedSinceAsked({ createdAt: asked, repliedSinceAsked: null })).toBeNull();
    expect(externalRepliedSinceAsked({ createdAt: asked })).toBeNull();
  });
});
