import {
  AGENT_SECRET_VALUE_MIN_LENGTH,
  OrchestratorMcpFailure,
  PreviewAutomationSecretUnavailableError,
  type AgentSecretError,
  type AgentSecretMcpFileInput,
  type AgentSecretMcpFileResult,
  type AgentSecretMcpListResult,
  type AgentSecretMcpRequestInput,
  type AgentSecretMcpRequestResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as AgentSecrets from "../agents/AgentSecrets.ts";
import * as McpGuardrails from "./McpGuardrails.ts";
import { holdsOrchestration, type McpInvocationScope } from "./McpInvocationContext.ts";

/**
 * Secret tools for agents. The rules live in `AgentSecrets`; this service only works out which
 * agent the calling thread belongs to and shapes the answer. The agent always comes from the
 * thread identity of the MCP credential, never from a tool argument, so a call can only name the
 * caller's own secrets. (An agent that can run commands on this machine is the server's own OS
 * user and could read the store directly; this is not a sandbox.) No method here returns a value
 * except `typingValue`, which exists for the browser typing tool alone.
 */
export class AgentSecretsMcpService extends Context.Service<
  AgentSecretsMcpService,
  {
    readonly request: (
      scope: McpInvocationScope,
      input: AgentSecretMcpRequestInput,
    ) => Effect.Effect<AgentSecretMcpRequestResult, OrchestratorMcpFailure>;
    readonly list: (
      scope: McpInvocationScope,
    ) => Effect.Effect<AgentSecretMcpListResult, OrchestratorMcpFailure>;
    readonly file: (
      scope: McpInvocationScope,
      input: AgentSecretMcpFileInput,
    ) => Effect.Effect<AgentSecretMcpFileResult, OrchestratorMcpFailure>;
    /**
     * A function that masks the calling agent's secret values (and their URL-encoded forms) in
     * anything on its way back to the model, such as a browser tool result. It is best-effort:
     * it matches text, not meaning. Identity when the agent holds no secrets. When the values
     * cannot be read it fails, and the caller must withhold what it was about to return.
     */
    readonly redactor: (
      scope: McpInvocationScope,
    ) => Effect.Effect<(value: unknown) => unknown, PreviewAutomationSecretUnavailableError>;
    /**
     * The value for `preview_type`'s `secretName`, with the sites the owner limited it to (empty
     * means any). Works whatever the agent's tool groups, since the browser group is checked by
     * the typing tool itself.
     */
    /**
     * The sites a key may be typed on, checked before the value is fetched so a page on the wrong
     * site never spends an "Allow once".
     */
    readonly typingOrigins: (
      scope: McpInvocationScope,
      name: string,
    ) => Effect.Effect<ReadonlyArray<string>, PreviewAutomationSecretUnavailableError>;
    /**
     * Fails while the owner has a sign-in card open for this conversation: the agent's browser
     * tools wait until the owner presses Done, so nothing can read what the owner types.
     */
    readonly requireBrowserFree: (
      scope: McpInvocationScope,
    ) => Effect.Effect<void, PreviewAutomationSecretUnavailableError>;
    readonly typingValue: (
      scope: McpInvocationScope,
      name: string,
    ) => Effect.Effect<
      { readonly value: Redacted.Redacted<string>; readonly allowedOrigins: ReadonlyArray<string> },
      PreviewAutomationSecretUnavailableError
    >;
  }
>()("t3/mcp/AgentSecretsMcpService") {}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

/** What the agent is told. Fixed sentences per reason, so no value can find its way in. */
const secretFailure = (error: AgentSecretError) => {
  switch (error.reason) {
    case "storage":
    case "file_failed":
      return failure("orchestration_error", error.message);
    case "not_an_agent_thread":
      return failure("invalid_request", "This session is unavailable for secure credentials.");
    case "agent_archived":
      return failure("invalid_request", "This agent is archived, so its secrets cannot be used.");
    case "secret_not_found":
      return failure(
        "invalid_request",
        "This agent has no secret with that name. Use secret_list to see the names, or secret_request to ask the owner.",
      );
    case "secret_limit":
      return failure("invalid_request", "This agent already holds the most secrets it may.");
    case "request_declined_recently":
      return failure(
        "invalid_request",
        "The owner declined a request for this secret a moment ago. Do not ask for it again for 10 minutes; carry on without it or tell the owner what you need.",
      );
    case "request_limit":
      return failure(
        "invalid_request",
        "Too many secret requests are waiting for the owner. Finish your turn and wait for answers.",
      );
    case "not_granted":
      return failure(
        "invalid_request",
        "The owner revoked this agent's access to that secret. Do not ask for it again; carry on without it or tell the owner what you need.",
      );
    case "approval_pending":
      return failure(
        "invalid_request",
        `The owner approves each use of this secret. A card asking for this use is waiting${
          error.requestId ? ` (request ${error.requestId})` : ""
        }; nothing was written. Finish your turn now: you will be told in a later message when the owner answers, and then call secret_file again.`,
      );
    case "approval_denied":
      return failure(
        "invalid_request",
        "The owner denied using this secret; nothing was written. Carry on without it or tell the owner what you need. Do not ask again for 10 minutes.",
      );
    case "approval_expired":
      return failure(
        "invalid_request",
        "The owner did not answer in time, so this use expired; nothing was written. Call secret_file again only if you still need it, and the owner will be asked again.",
      );
    case "card_data":
      return failure(
        "invalid_request",
        "CodeWrench doesn't store card numbers, security codes or government ID numbers. Never ask the user to type a card number; use spend_request before anything that costs money.",
      );
    case "shared_secret":
      return failure(
        "invalid_request",
        "The owner shared this key with you from another agent, so only the owner can replace it. Tell the owner it stopped working; they can rotate it on the Accounts & keys page.",
      );
    case "thread_unavailable":
      return failure(
        "invalid_request",
        "This secret needs the owner's OK for each use, which only works from a conversation.",
      );
    default:
      return failure("invalid_request", error.message);
  }
};

const asFailure = <A, R>(
  effect: Effect.Effect<A, AgentSecretError | OrchestratorMcpFailure, R>,
): Effect.Effect<A, OrchestratorMcpFailure, R> =>
  effect.pipe(Effect.catchTag("AgentSecretError", (error) => Effect.fail(secretFailure(error))));

const typingFailure = (error: AgentSecretError, secretName: string) =>
  new PreviewAutomationSecretUnavailableError({
    secretName,
    ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
    reason:
      error.reason === "not_an_agent_thread" ||
      error.reason === "agent_archived" ||
      error.reason === "secret_not_found" ||
      error.reason === "not_granted" ||
      error.reason === "approval_pending" ||
      error.reason === "approval_denied" ||
      error.reason === "approval_expired"
        ? error.reason
        : "storage",
  });

/** Values this short are refused when stored (`AGENT_SECRET_VALUE_MIN_LENGTH`), so every one can be masked. */
const MASK = "[secret]";

/** The value, as a URL would carry it: percent-encoded, and with `+` for spaces. */
const needlesFor = (value: string): ReadonlyArray<string> => {
  const variants =
    value.trim().length >= AGENT_SECRET_VALUE_MIN_LENGTH
      ? [...new Set([value, value.trim()])]
      : [value];
  return variants.flatMap((variant) => {
    const encoded = encodeURIComponent(variant);
    return [variant, encoded, encoded.replaceAll("%20", "+")];
  });
};

const maskText = (text: string, needles: ReadonlyArray<string>) =>
  needles.reduce((current, needle) => current.split(needle).join(MASK), text);

/** Replaces every occurrence of a secret value in the strings of a JSON-like value. */
const maskNeedles = (value: unknown, needles: ReadonlyArray<string>): unknown => {
  if (typeof value === "string") return maskText(value, needles);
  if (Array.isArray(value)) return value.map((entry) => maskNeedles(entry, needles));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, maskNeedles(entry, needles)]),
    );
  }
  return value;
};

const make = Effect.gen(function* () {
  const secrets = yield* AgentSecrets.AgentSecrets;

  // Secrets belong to the calling agent, so they stay available when the owner switched Other
  // Conversations off: that switch is about reaching beyond the agent's own thread.
  const requireCapability = (scope: McpInvocationScope) =>
    holdsOrchestration(scope)
      ? Effect.void
      : Effect.fail(
          failure(
            "capability_denied",
            "This MCP credential does not grant orchestration capabilities.",
          ),
        );

  return AgentSecretsMcpService.of({
    request: (scope, input) =>
      Effect.gen(function* () {
        yield* requireCapability(scope);
        McpGuardrails.recordVaultToolUse(scope, "secret_request");
        const agent = yield* secrets.agentForThread(scope.threadId);
        return yield* secrets.createRequest({
          agentId: agent.agentId,
          threadId: scope.threadId,
          name: input.name,
          label: input.label,
          reason: input.reason,
          kind: input.kind,
          suggestedOrigin: input.suggestedOrigin,
          replace: input.replace === true,
        });
      }).pipe(asFailure),
    list: (scope) =>
      Effect.gen(function* () {
        yield* requireCapability(scope);
        McpGuardrails.recordVaultToolUse(scope, "secret_list");
        const agent = yield* secrets.agentForThread(scope.threadId);
        const usable = yield* secrets.listUsable({
          agentId: agent.agentId,
          threadId: scope.threadId,
        });
        return {
          agentId: agent.agentId,
          secrets: usable.map(({ summary, policy, shared }) => ({
            name: summary.name,
            label: summary.label,
            kind: summary.kind,
            allowedOrigins: summary.allowedOrigins,
            policy,
            ...(shared ? { shared } : {}),
          })),
        };
      }).pipe(asFailure),
    file: (scope, input) =>
      Effect.gen(function* () {
        yield* requireCapability(scope);
        const agent = yield* secrets.agentForThread(scope.threadId);
        const path = yield* secrets.useFile({
          agentId: agent.agentId,
          name: input.name,
          threadId: scope.threadId,
          purpose: input.purpose,
        });
        return { name: input.name, path };
      }).pipe(asFailure),
    redactor: (scope) =>
      secrets.valuesForThread(scope.threadId).pipe(
        Effect.mapError(
          () => new PreviewAutomationSecretUnavailableError({ reason: "masking_unavailable" }),
        ),
        Effect.map((held) => {
          const needles = held
            .map((value) => Redacted.value(value))
            .filter((value) => value.length >= AGENT_SECRET_VALUE_MIN_LENGTH)
            .flatMap(needlesFor)
            .toSorted((a, b) => b.length - a.length);
          return needles.length === 0
            ? (value: unknown) => value
            : (value: unknown) => maskNeedles(value, needles);
        }),
      ),
    typingOrigins: (scope, name) =>
      Effect.gen(function* () {
        const agent = yield* secrets.agentForThread(scope.threadId);
        return yield* secrets.typingOrigins({
          agentId: agent.agentId,
          name,
          threadId: scope.threadId,
        });
      }).pipe(Effect.mapError((error) => typingFailure(error, name))),
    requireBrowserFree: (scope) =>
      secrets.signInPending(scope.threadId).pipe(
        // Fail closed: if the cards cannot be read, the browser waits too.
        Effect.orElseSucceed(() => true),
        Effect.flatMap((pending) =>
          pending
            ? Effect.fail(
                new PreviewAutomationSecretUnavailableError({ reason: "sign_in_in_progress" }),
              )
            : Effect.void,
        ),
      ),
    typingValue: (scope, name) =>
      Effect.gen(function* () {
        const agent = yield* secrets.agentForThread(scope.threadId);
        return yield* secrets.useForTyping({
          agentId: agent.agentId,
          name,
          threadId: scope.threadId,
        });
      }).pipe(Effect.mapError((error) => typingFailure(error, name))),
  });
});

export const layer: Layer.Layer<AgentSecretsMcpService, never, AgentSecrets.AgentSecrets> =
  Layer.effect(AgentSecretsMcpService, make);
