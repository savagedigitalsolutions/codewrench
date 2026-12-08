// @effect-diagnostics nodeBuiltinImport:off - temp fixtures for send-guard policy files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type AgentApprovalError,
  type SignInNeededMcpInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as AgentApprovals from "../agents/AgentApprovals.ts";
import * as AgentApprovalsMcpService from "./AgentApprovalsMcpService.ts";
import * as McpGuardrails from "./McpGuardrails.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function makeScope(overrides: Partial<McpInvocationScope> = {}): McpInvocationScope {
  return {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
    providerSessionId: "session-1",
    providerInstanceId: ProviderInstanceId.make("provider-1"),
    capabilities: new Set(["orchestration", "preview", "computer"]),
    issuedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("McpGuardrails", () => {
  afterEach(() => {
    McpGuardrails.resetMcpGuardrailState();
  });

  describe("guardSignInNeeded", () => {
    it("blocks default high-risk domains until a vault tool is invoked in the same run", () => {
      const state = McpGuardrails.createMcpGuardrailState();
      const scope = makeScope();

      for (const url of [
        "https://dash.cloudflare.com/login",
        "https://accounts.google.com/v3/signin",
        "https://dashboard.stripe.com/login",
        "https://biz.yelp.com/login",
        "https://www.clutch.co/login",
      ]) {
        const decision = McpGuardrails.guardSignInNeeded(scope, { url }, { state });
        expect(decision.allowed).toBe(false);
        if (!decision.allowed) {
          expect(decision.code).toBe("high_risk_vault_check_required");
        }
      }

      // Suffix-trick domains must not falsely match high-risk rules.
      const nonMatching = McpGuardrails.guardSignInNeeded(
        scope,
        { url: "https://notgoogle.com/login" },
        { state },
      );
      expect(nonMatching).toEqual({ allowed: true, domain: "notgoogle.com" });

      // Once any vault tool runs in this scope, high-risk sign-in is allowed.
      McpGuardrails.recordVaultToolUse(scope, "secret_list", state);
      const afterVault = McpGuardrails.guardSignInNeeded(
        scope,
        { url: "https://dash.cloudflare.com/login" },
        { state },
      );
      expect(afterVault).toEqual({ allowed: true, domain: "dash.cloudflare.com" });
    });

    it("supports custom high-risk domains via env and accepts vault_fill / secret_request", () => {
      const state = McpGuardrails.createMcpGuardrailState();
      const scopeA = makeScope({ providerSessionId: "codex-session" });
      const scopeB = makeScope({ providerSessionId: "antigravity-session" });
      const env = { CODEWRENCH_HIGH_RISK_SIGN_IN_DOMAINS: "godaddy.com, namecheap.com" };

      const blocked = McpGuardrails.guardSignInNeeded(
        scopeA,
        { url: "https://sso.godaddy.com/" },
        { state, env },
      );
      expect(blocked.allowed).toBe(false);

      McpGuardrails.recordVaultToolUse(scopeA, "vault_fill", state);
      expect(
        McpGuardrails.guardSignInNeeded(scopeA, { url: "https://sso.godaddy.com/" }, { state, env })
          .allowed,
      ).toBe(true);

      // Separate run still requires its own vault check.
      expect(
        McpGuardrails.guardSignInNeeded(scopeB, { url: "https://sso.godaddy.com/" }, { state, env })
          .allowed,
      ).toBe(false);
      McpGuardrails.recordVaultToolUse(scopeB, "secret_request", state);
      expect(
        McpGuardrails.guardSignInNeeded(scopeB, { url: "https://sso.godaddy.com/" }, { state, env })
          .allowed,
      ).toBe(true);
    });

    it("suppresses duplicate sign_in_needed cards per normalized domain in the same run", () => {
      const state = McpGuardrails.createMcpGuardrailState();
      const scope = makeScope();

      const first = McpGuardrails.guardSignInNeeded(
        scope,
        { url: "https://www.example.com/login" },
        { state },
      );
      expect(first).toEqual({ allowed: true, domain: "example.com" });

      McpGuardrails.recordSignInDomainRaised(scope, "example.com", state);

      const duplicate = McpGuardrails.guardSignInNeeded(
        scope,
        { url: "https://example.com/auth?next=/dashboard" },
        { state },
      );
      expect(duplicate.allowed).toBe(false);
      if (!duplicate.allowed) {
        expect(duplicate.code).toBe("duplicate_sign_in_domain");
      }

      // Different domain in same run is allowed.
      expect(
        McpGuardrails.guardSignInNeeded(
          scope,
          { url: "https://other.example.org/login" },
          { state },
        ).allowed,
      ).toBe(true);

      // Fresh run (new issuedAt) may raise the original domain again.
      const nextRun = makeScope({ issuedAt: scope.issuedAt + 1 });
      expect(
        McpGuardrails.guardSignInNeeded(nextRun, { url: "https://example.com/login" }, { state })
          .allowed,
      ).toBe(true);
    });

    it.effect(
      "enforces high-risk vault check and duplicate suppression in AgentApprovalsMcpService",
      () =>
        Effect.gen(function* () {
          let signInCalls = 0;
          const fakeApprovals = Layer.succeed(AgentApprovals.AgentApprovals, {
            requestSpend: () => Effect.die("unused"),
            spendStatus: () => Effect.die("unused"),
            requestSignIn: (_threadId: ThreadId, input: SignInNeededMcpInput) => {
              signInCalls += 1;
              return Effect.succeed({
                requestId: `req-${signInCalls}`,
                status: "pending",
                url: input.url,
                ownerSees: "shared_browser",
              }) as unknown as Effect.Effect<
                ReturnType<
                  AgentApprovals.AgentApprovals["Service"]["requestSignIn"]
                > extends Effect.Effect<infer A, unknown, unknown>
                  ? A
                  : never,
                AgentApprovalError
              >;
            },
          } as unknown as AgentApprovals.AgentApprovals["Service"]);
          const serviceLayer = AgentApprovalsMcpService.layer.pipe(Layer.provide(fakeApprovals));
          const scope = makeScope({ providerSessionId: "approval-svc-run" });

          const result = yield* Effect.gen(function* () {
            const svc = yield* AgentApprovalsMcpService.AgentApprovalsMcpService;
            const blocked = yield* Effect.exit(
              svc.signInNeeded(scope, {
                url: "https://dash.cloudflare.com/login",
              }),
            );
            expect(Exit.isFailure(blocked)).toBe(true);
            expect(signInCalls).toBe(0);

            McpGuardrails.recordVaultToolUse(scope, "secret_list");
            const allowed = yield* svc.signInNeeded(scope, {
              url: "https://dash.cloudflare.com/login",
            });
            expect(allowed.requestId).toBe("req-1");
            expect(signInCalls).toBe(1);

            const duplicate = yield* Effect.exit(
              svc.signInNeeded(scope, {
                url: "https://dash.cloudflare.com/other",
              }),
            );
            expect(Exit.isFailure(duplicate)).toBe(true);
            expect(signInCalls).toBe(1);
          }).pipe(Effect.provide(serviceLayer));

          return result;
        }),
    );
  });

  describe("guardThreadLaunch", () => {
    it("blocks top-level thread launches when CODEWRENCH_BLOCK_THREAD_LAUNCH is enabled", () => {
      const state = McpGuardrails.createMcpGuardrailState();
      const scope = makeScope();
      const decision = McpGuardrails.guardThreadLaunch(
        scope,
        { tool: "t3_thread_launch", count: 1 },
        { state, env: { CODEWRENCH_BLOCK_THREAD_LAUNCH: "1" } },
      );
      expect(decision.allowed).toBe(false);
      if (!decision.allowed) {
        expect(decision.code).toBe("thread_launch_blocked");
      }
    });

    it("enforces per-run fan-out cap while allowing idempotent clientRequestId retries", () => {
      const state = McpGuardrails.createMcpGuardrailState();
      const scope = makeScope();
      const env = { CODEWRENCH_MAX_THREAD_LAUNCHES_PER_RUN: "2" };

      expect(
        McpGuardrails.guardThreadLaunch(
          scope,
          { tool: "create_threads", count: 2, clientRequestId: "batch-1" },
          { state, env },
        ),
      ).toEqual({ allowed: true });
      McpGuardrails.recordThreadLaunch(
        scope,
        { tool: "create_threads", count: 2, clientRequestId: "batch-1" },
        state,
      );

      // Idempotent retry with same clientRequestId passes.
      expect(
        McpGuardrails.guardThreadLaunch(
          scope,
          { tool: "create_threads", count: 2, clientRequestId: "batch-1" },
          { state, env },
        ),
      ).toEqual({ allowed: true });

      // Another launch exceeds the cap.
      const overflow = McpGuardrails.guardThreadLaunch(
        scope,
        { tool: "t3_thread_launch", count: 1 },
        { state, env },
      );
      expect(overflow.allowed).toBe(false);
      if (!overflow.allowed) {
        expect(overflow.code).toBe("thread_launch_limit_exceeded");
      }
    });
  });

  describe("guardPreviewSend and loadPreviewSendGuardPolicy", () => {
    it("allows everything when no hold policy is configured and ignores benign non-send actions", () => {
      const emptyPolicy = McpGuardrails.loadPreviewSendGuardPolicy({
        env: {},
        homeDir: NodePath.join(NodeOS.tmpdir(), "nonexistent-codewrench-guardrail-home"),
      });
      expect(McpGuardrails.hasActivePreviewSendPolicy(emptyPolicy)).toBe(false);
      expect(
        McpGuardrails.guardPreviewSend({
          action: { kind: "press", key: "Enter" },
          url: "https://mail.missiveapp.com/#inbox/conversations/conv-123",
          policy: emptyPolicy,
        }),
      ).toEqual({ allowed: true });

      const activePolicy = McpGuardrails.loadPreviewSendGuardPolicy({
        env: { CODEWRENCH_CLIENT_HOLD_DOMAINS: "missiveapp.com" },
        homeDir: NodePath.join(NodeOS.tmpdir(), "nonexistent-codewrench-guardrail-home"),
      });
      expect(
        McpGuardrails.guardPreviewSend({
          action: { kind: "click", locator: 'button:has-text("Save Draft")' },
          url: "https://mail.missiveapp.com/#inbox/conversations/conv-123",
          policy: activePolicy,
        }),
      ).toEqual({ allowed: true });
      expect(
        McpGuardrails.guardPreviewSend({
          action: { kind: "press", key: "Escape" },
          url: "https://mail.missiveapp.com/#inbox/conversations/conv-123",
          policy: activePolicy,
        }),
      ).toEqual({ allowed: true });
      expect(
        McpGuardrails.guardPreviewSend({
          action: { kind: "evaluate", expression: "document.title" },
          url: "https://mail.missiveapp.com/#inbox/conversations/conv-123",
          policy: activePolicy,
        }),
      ).toEqual({ allowed: true });
    });

    it("blocks preview click, press, and evaluate sends on env domains, policy JSON, and active client holds while ignoring cleared holds", () => {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcp-guardrails-"));
      try {
        const policyFile = NodePath.join(tmpDir, "client-holds.json");
        NodeFS.writeFileSync(
          policyFile,
          encodeUnknownJson({
            blockedDomains: ["portal.protected-example.com"],
            blockedUrlSubstrings: ["crm.example.org/compose"],
            blockedApps: ["Slack"],
          }),
        );

        const holdsDir = NodePath.join(tmpDir, "client-holds");
        NodeFS.mkdirSync(holdsDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(holdsDir, "active-client.json"),
          encodeUnknownJson({
            slug: "active-client",
            client: "Active Client LLC",
            cleared_at: null,
            missive_conversations: ["conv-active-999"],
            portal_conversations: ["portal-msg-42"],
          }),
        );
        NodeFS.writeFileSync(
          NodePath.join(holdsDir, "cleared-client.json"),
          encodeUnknownJson({
            slug: "cleared-client",
            client: "Cleared Client",
            cleared_at: "2026-12-01T00:00:00Z",
            missive_conversations: ["conv-cleared-111"],
          }),
        );

        const policy = McpGuardrails.loadPreviewSendGuardPolicy({
          env: { CODEWRENCH_CLIENT_HOLD_DOMAINS: "outreach.example.net" },
          homeDir: tmpDir,
          policyFilePath: policyFile,
          clientHoldsDir: holdsDir,
        });

        // Active Missive conversation hold blocks click, press, and evaluate submit.
        const activeMissiveUrl = "https://mail.missiveapp.com/#inbox/conversations/conv-active-999";
        expect(
          McpGuardrails.guardPreviewSend({
            action: { kind: "click", locator: 'button:has-text("Send")' },
            url: activeMissiveUrl,
            policy,
          }).allowed,
        ).toBe(false);
        expect(
          McpGuardrails.guardPreviewSend({
            action: { kind: "press", key: "Enter", modifiers: ["Control"] },
            url: activeMissiveUrl,
            policy,
          }).allowed,
        ).toBe(false);
        expect(
          McpGuardrails.guardPreviewSend({
            action: {
              kind: "evaluate",
              expression: "document.querySelector('form').requestSubmit()",
            },
            url: activeMissiveUrl,
            policy,
          }).allowed,
        ).toBe(false);

        // Cleared Missive hold does NOT block.
        expect(
          McpGuardrails.guardPreviewSend({
            action: { kind: "click", locator: 'button:has-text("Send")' },
            url: "https://mail.missiveapp.com/#inbox/conversations/conv-cleared-111",
            policy,
          }),
        ).toEqual({ allowed: true });

        // Active portal hold, policy JSON domain, policy JSON URL substring, and env domain all block.
        expect(
          McpGuardrails.guardPreviewSend({
            action: { kind: "click", selector: 'button[type="submit"]' },
            url: "https://portal.candidstudiNodeOS.net/messages/portal-msg-42",
            policy,
          }).allowed,
        ).toBe(false);
        expect(
          McpGuardrails.guardPreviewSend({
            action: { kind: "press", key: "Return" },
            url: "https://portal.protected-example.com/inbox",
            policy,
          }).allowed,
        ).toBe(false);
        expect(
          McpGuardrails.guardPreviewSend({
            action: { kind: "press", key: "Enter" },
            url: "https://crm.example.org/compose?to=client",
            policy,
          }).allowed,
        ).toBe(false);
        expect(
          McpGuardrails.guardPreviewSend({
            action: { kind: "click", locator: 'role=button[name="Send Reply"]' },
            url: "https://app.outreach.example.net/threads/1",
            policy,
          }).allowed,
        ).toBe(false);

        // Computer send guard blocks Return/ctrl+Return in blockedApps and Missive with active hold.
        expect(
          McpGuardrails.guardComputerSend({
            action: { _tag: "key", combo: "ctrl+Return" },
            frontmostApp: "Missive",
            policy,
          }).allowed,
        ).toBe(false);
        expect(
          McpGuardrails.guardComputerSend({
            action: { _tag: "key", combo: "Return" },
            frontmostApp: "Slack",
            policy,
          }).allowed,
        ).toBe(false);
        expect(
          McpGuardrails.guardComputerSend({
            action: { _tag: "key", combo: "Return" },
            frontmostApp: "Terminal",
            policy,
          }),
        ).toEqual({ allowed: true });
        expect(
          McpGuardrails.guardComputerSend({
            action: { _tag: "key", combo: "Escape" },
            frontmostApp: "Missive",
            policy,
          }),
        ).toEqual({ allowed: true });
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
