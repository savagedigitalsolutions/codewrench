import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { AgentSecretUseApproval, SignInApproval, SpendApproval } from "./agentAccounts.ts";
import { AgentCheckIn } from "./agentGoals.ts";
import { AgentSecretRequest } from "./agentSecrets.ts";
import { DirectorItem } from "./directorBoard.ts";

const decodeSpendApproval = Schema.decodeUnknownSync(SpendApproval);
const decodeSignInApproval = Schema.decodeUnknownSync(SignInApproval);
const decodeAgentSecretUseApproval = Schema.decodeUnknownSync(AgentSecretUseApproval);
const decodeAgentSecretRequest = Schema.decodeUnknownSync(AgentSecretRequest);
const decodeAgentCheckIn = Schema.decodeUnknownSync(AgentCheckIn);
const decodeDirectorItem = Schema.decodeUnknownSync(DirectorItem);

describe("inline thread context contract schemas", () => {
  const threadContextCases: ReadonlyArray<{
    readonly label: string;
    readonly extra: {
      readonly threadTitle?: string | null;
      readonly latestAssistantPreview?: string | null;
    };
  }> = [
    { label: "omitted (legacy server)", extra: {} },
    { label: "explicit nulls", extra: { threadTitle: null, latestAssistantPreview: null } },
    {
      label: "populated context",
      extra: {
        threadTitle: "Renew Domain",
        latestAssistantPreview: "Verified pricing and ready for approval.",
      },
    },
  ];

  it.each(threadContextCases)(
    "decodes approval, secret, check-in, and board item with $label",
    ({ extra }) => {
      const spend = decodeSpendApproval({
        _tag: "spend",
        id: "spend-1",
        agentId: "agent-a",
        agentLabel: "Finance",
        threadId: "thread-1",
        amount: "12.00",
        currency: "USD",
        payee: "Cloudflare",
        purpose: "Domain renewal",
        link: null,
        createdAt: "2026-11-29T10:00:00.000Z",
        expiresAt: "2026-11-29T10:15:00.000Z",
        ...extra,
      });
      const signIn = decodeSignInApproval({
        _tag: "sign_in",
        id: "signin-1",
        agentId: "agent-a",
        agentLabel: "Finance",
        threadId: "thread-1",
        host: "dash.cloudflare.com",
        url: "https://dash.cloudflare.com/login",
        computerAgentId: null,
        tabId: "tab-1",
        wall: "login",
        createdAt: "2026-11-29T10:00:00.000Z",
        ...extra,
      });
      const secretUse = decodeAgentSecretUseApproval({
        _tag: "secret_use",
        id: "use-1",
        secretId: "sec-1",
        secretName: "API_KEY",
        secretLabel: "API Key",
        agentId: "agent-a",
        agentLabel: "Finance",
        threadId: "thread-1",
        purpose: "Run invoice sync",
        createdAt: "2026-11-29T10:00:00.000Z",
        expiresAt: "2026-11-29T10:15:00.000Z",
        ...extra,
      });
      const secretRequest = decodeAgentSecretRequest({
        id: "req-1",
        agentId: "agent-a",
        threadId: "thread-1",
        name: "WEBHOOK_SECRET",
        label: "Webhook Secret",
        reason: "Verify billing callbacks.",
        kind: "api_key",
        replaces: false,
        suggestedOrigin: null,
        status: "pending",
        createdAt: "2026-11-29T10:00:00.000Z",
        expiresAt: "2026-11-29T10:15:00.000Z",
        resolvedAt: null,
        ...extra,
      });
      const checkIn = decodeAgentCheckIn({
        id: "chk-1",
        goalId: "goal-1",
        agentId: "agent-a",
        threadId: "thread-1",
        runId: "run-1",
        summary: "Completed triage.",
        needsFromOwner: null,
        source: "agent",
        status: "pending",
        ownerNote: null,
        createdAt: "2026-11-29T10:00:00.000Z",
        reviewedAt: null,
        ...extra,
      });
      const item = decodeDirectorItem({
        id: "item-1",
        initiativeId: null,
        parentItemId: null,
        projectId: null,
        title: "Publish changelog",
        spec: "Ship v2.4 notes.",
        acceptance: [],
        laneAgentId: "writer",
        state: "needs_owner",
        priority: "normal",
        origin: "director",
        attempts: 0,
        maxAttempts: 2,
        dependsOn: [],
        threadId: "thread-1",
        runId: null,
        expectedMinutes: 15,
        startedAt: null,
        lastProgressAt: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        holdReason: null,
        question: "Ready to send?",
        questionKind: "confirm_done",
        lastError: null,
        costUsd: 0,
        budgetCapUsd: null,
        dispatchAcceptedAt: null,
        createdAt: "2026-11-29T10:00:00.000Z",
        updatedAt: "2026-11-29T10:00:00.000Z",
        revision: 1,
        ...extra,
      });

      for (const decoded of [spend, signIn, secretUse, secretRequest, checkIn, item]) {
        expect(decoded.threadTitle).toBe(extra.threadTitle);
        expect(decoded.latestAssistantPreview).toBe(extra.latestAssistantPreview);
      }
    },
  );
});
