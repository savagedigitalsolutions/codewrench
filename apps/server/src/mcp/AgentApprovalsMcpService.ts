import {
  OrchestratorMcpFailure,
  type AgentApprovalError,
  type SignInNeededMcpInput,
  type SignInNeededMcpResult,
  type SpendRequestMcpInput,
  type SpendRequestMcpResult,
  type SpendStatusMcpInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AgentApprovals from "../agents/AgentApprovals.ts";
import * as McpGuardrails from "./McpGuardrails.ts";
import { holdsOrchestration, type McpInvocationScope } from "./McpInvocationContext.ts";

/**
 * The agent's side of the approval cards: ask before spending, and say when a sign-in wall needs
 * the owner. The agent always comes from the MCP credential's thread, never from an argument, and
 * no tool here can answer a card: only the owner's client can.
 */
export class AgentApprovalsMcpService extends Context.Service<
  AgentApprovalsMcpService,
  {
    readonly spendRequest: (
      scope: McpInvocationScope,
      input: SpendRequestMcpInput,
    ) => Effect.Effect<SpendRequestMcpResult, OrchestratorMcpFailure>;
    readonly spendStatus: (
      scope: McpInvocationScope,
      input: SpendStatusMcpInput,
    ) => Effect.Effect<SpendRequestMcpResult, OrchestratorMcpFailure>;
    readonly signInNeeded: (
      scope: McpInvocationScope,
      input: SignInNeededMcpInput,
    ) => Effect.Effect<SignInNeededMcpResult, OrchestratorMcpFailure>;
  }
>()("t3/mcp/AgentApprovalsMcpService") {}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

/** Fixed sentences per reason. */
const approvalFailure = (error: AgentApprovalError) => {
  switch (error.reason) {
    case "storage":
      return failure("orchestration_error", error.message);
    case "not_an_agent_thread":
      return failure("invalid_request", "This conversation cannot ask the owner for approvals.");
    case "invalid_amount":
      return failure(
        "invalid_request",
        'amount must be a positive decimal with up to two places, for example "640.00".',
      );
    case "invalid_currency":
      return failure("invalid_request", "currency must be a three-letter code such as USD.");
    case "invalid_url":
      return failure(
        "invalid_request",
        "The link must be an https address without a user name or password in it.",
      );
    case "card_data":
      return failure(
        "invalid_request",
        "CodeWrench doesn't store card numbers. Remove the card details; never ask the user to type a card number.",
      );
    case "limit":
      return failure(
        "invalid_request",
        "Too many approval cards from this agent are waiting for the owner. Finish your turn and wait for answers.",
      );
    case "not_found":
      return failure("invalid_request", "No request with that id was made by this agent.");
    default:
      return failure("invalid_request", error.message);
  }
};

const make = Effect.gen(function* () {
  const approvals = yield* AgentApprovals.AgentApprovals;
  const requireCapability = (scope: McpInvocationScope) =>
    holdsOrchestration(scope)
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );
  const asFailure = <A>(effect: Effect.Effect<A, AgentApprovalError | OrchestratorMcpFailure>) =>
    effect.pipe(
      Effect.catchTag("AgentApprovalError", (error) => Effect.fail(approvalFailure(error))),
    );
  return AgentApprovalsMcpService.of({
    spendRequest: (scope, input) =>
      requireCapability(scope).pipe(
        Effect.andThen(approvals.requestSpend(scope.threadId, input)),
        asFailure,
      ),
    spendStatus: (scope, input) =>
      requireCapability(scope).pipe(
        Effect.andThen(approvals.spendStatus(scope.threadId, input.requestId)),
        asFailure,
      ),
    signInNeeded: (scope, input) =>
      Effect.gen(function* () {
        yield* requireCapability(scope);
        const decision = McpGuardrails.guardSignInNeeded(scope, input);
        if (!decision.allowed) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: decision.message,
          });
        }
        const created = yield* approvals.requestSignIn(scope.threadId, input);
        McpGuardrails.recordSignInDomainRaised(scope, decision.domain);
        return created;
      }).pipe(asFailure),
  });
});

export const layer: Layer.Layer<AgentApprovalsMcpService, never, AgentApprovals.AgentApprovals> =
  Layer.effect(AgentApprovalsMcpService, make);
