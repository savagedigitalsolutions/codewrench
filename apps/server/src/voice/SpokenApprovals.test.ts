import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  checkSpokenApprovalSafety,
  describePendingApprovals,
  formatSpokenApprovalReadBack,
  matchPendingApproval,
  parseSpokenApprovalIntent,
  type SpokenApprovalRequestSummary,
} from "./SpokenApprovals.ts";

const sampleRequest: SpokenApprovalRequestSummary = {
  requestId: "req-1",
  threadId: ThreadId.make("thread-1"),
  threadTitle: "Auth refactor",
  requestKind: "command",
  prompt: "pnpm test packages/shared",
  source: "board_item",
};

describe("SpokenApprovals", () => {
  it("parses list, approve, and decline spoken approval intents including natural pronouns", () => {
    expect(parseSpokenApprovalIntent("What approvals are pending?")).toEqual({ action: "list" });
    expect(parseSpokenApprovalIntent("what's waiting for my approval")).toEqual({ action: "list" });
    expect(parseSpokenApprovalIntent("approve it")).toEqual({ action: "approve", query: null });
    expect(parseSpokenApprovalIntent("go ahead")).toEqual({ action: "approve", query: null });
    expect(parseSpokenApprovalIntent("go ahead with the auth refactor")).toEqual({
      action: "approve",
      query: "auth refactor",
    });
    expect(parseSpokenApprovalIntent("allow it")).toEqual({ action: "approve", query: null });
    expect(parseSpokenApprovalIntent("please approve the auth refactor")).toEqual({
      action: "approve",
      query: "auth refactor",
    });
    expect(parseSpokenApprovalIntent("deny that")).toEqual({ action: "decline", query: null });
    expect(parseSpokenApprovalIntent("reject the database command")).toEqual({
      action: "decline",
      query: "database command",
    });
    expect(parseSpokenApprovalIntent("how is the board looking")).toBeNull();
  });

  it("blocks destructive, elevated, secret, spend, sign-in, and MCP elicitation requests from voice approval", () => {
    expect(checkSpokenApprovalSafety(sampleRequest).allowedByVoice).toBe(true);

    expect(
      checkSpokenApprovalSafety({
        requestKind: "command",
        prompt: "rm -rf /tmp/build && git push --force origin main",
      }).allowedByVoice,
    ).toBe(false);

    expect(
      checkSpokenApprovalSafety({
        requestKind: "command",
        prompt: "sudo apt-get install jq",
      }).allowedByVoice,
    ).toBe(false);

    expect(
      checkSpokenApprovalSafety({
        requestKind: "file-read",
        prompt: "/repo/.env.production",
      }).allowedByVoice,
    ).toBe(false);

    expect(
      checkSpokenApprovalSafety({
        requestKind: "mcp-elicitation",
        prompt: "Grant OAuth scope",
      }).allowedByVoice,
    ).toBe(false);

    expect(
      checkSpokenApprovalSafety({
        requestKind: "permission",
        prompt: "Use secret stripe_live_key",
        source: "secret_use",
      }).allowedByVoice,
    ).toBe(false);

    expect(
      checkSpokenApprovalSafety({
        requestKind: "permission",
        prompt: "Spend 49 USD to OpenAI",
        source: "spend",
      }).allowedByVoice,
    ).toBe(false);

    expect(
      checkSpokenApprovalSafety({
        requestKind: "permission",
        prompt: "Sign in to billing.example.com",
        source: "sign_in",
      }).allowedByVoice,
    ).toBe(false);
  });

  it("matches pending approvals by query, word overlap, or lastReferencedId and formats read-backs", () => {
    const second: SpokenApprovalRequestSummary = {
      requestId: "req-2",
      threadId: ThreadId.make("thread-2"),
      threadTitle: "Gallery delivery check",
      requestKind: "command",
      prompt: "Confirm gallery link looks right",
      source: "board_item",
      agentName: "Client Delivery Desk",
    };
    expect(matchPendingApproval([sampleRequest], null)?.requestId).toBe("req-1");
    expect(matchPendingApproval([sampleRequest, second], null)).toBeNull();
    expect(matchPendingApproval([sampleRequest, second], null, "req-2")?.requestId).toBe("req-2");
    expect(matchPendingApproval([sampleRequest, second], "gallery check")?.requestId).toBe("req-2");
    expect(matchPendingApproval([sampleRequest, second], "auth")?.requestId).toBe("req-1");
    expect(describePendingApprovals([])).toContain("no pending approvals");
    expect(describePendingApprovals([sampleRequest])).toContain("1 approval is waiting");
    expect(formatSpokenApprovalReadBack(sampleRequest, "accept")).toContain("Say yes to confirm.");
    expect(formatSpokenApprovalReadBack(second, "decline")).toContain("Decline ");
  });
});
