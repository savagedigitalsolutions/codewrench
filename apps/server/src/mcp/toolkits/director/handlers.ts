import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as DirectorMcpService from "../../DirectorMcpService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { DirectorToolkit } from "./tools.ts";

export const ITEM_CREATE_MODEL_REQUIRED_MESSAGE =
  "Set jobKind (planning, build, review, copy, research or sweep) so the model guide picks the right model, or pass an explicit model pin.";

const withService = <A, E>(
  run: (
    service: DirectorMcpService.DirectorMcpService["Service"],
    scope: McpInvocationContext.McpInvocationScope,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const service = yield* DirectorMcpService.DirectorMcpService;
    return yield* run(service, scope);
  });

const handlers = {
  director_sessions: (input) =>
    withService((service, scope) => service.sessions(scope, input.threadId)),
  director_session_action: (input) =>
    withService((service, scope) =>
      service
        .sessionAction(scope, input.threadId, input.action)
        .pipe(Effect.as({ threadId: input.threadId })),
    ),
  board_status: () => withService((service, scope) => service.boardStatus(scope)),
  initiative_create: (input) =>
    withService((service, scope) =>
      service.command(scope, { _tag: "initiative.create", ...input }),
    ),
  outcome_add: (input) => withService((service, scope) => service.outcomeAdd(scope, input)),
  initiative_update: (input) =>
    withService((service, scope) =>
      service.command(scope, { _tag: "initiative.update", ...input }),
    ),
  item_create: (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (!McpInvocationContext.holdsOrchestration(scope)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This MCP credential does not grant orchestration capabilities.",
        });
      }
      if (input.jobKind == null && input.model == null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: ITEM_CREATE_MODEL_REQUIRED_MESSAGE,
        });
      }
      const service = yield* DirectorMcpService.DirectorMcpService;
      return yield* service.command(scope, { _tag: "item.create", ...input });
    }),
  item_close: (input) =>
    withService((service, scope) => service.command(scope, { _tag: "item.cancel", ...input })),
  item_assign: (input) =>
    withService((service, scope) => service.command(scope, { _tag: "item.reassign", ...input })),
  item_update: (input) =>
    withService((service, scope) => service.command(scope, { _tag: "item.update", ...input })),
  item_inspect: (input) =>
    withService((service, scope) => service.itemInspect(scope, input.itemId)),
  item_answer: (input) => withService((service, scope) => service.itemAnswer(scope, input)),
  item_escalate_to_owner: (input) =>
    withService((service, scope) =>
      service.escalate(scope, {
        itemId: input.itemId,
        question: input.question,
        recommendation: input.recommendation,
        checkedSummary: input.checkedSummary,
        kind: input.kind ?? "run_again",
        choices: input.choices ?? [],
      }),
    ),
  escalate: (input) =>
    withService((service, scope) =>
      service.escalate(scope, {
        itemId: input.itemId,
        question: input.question,
        recommendation: input.recommendation,
        checkedSummary: input.checkedSummary,
        kind: input.kind ?? "run_again",
        choices: input.choices ?? [],
      }),
    ),
  checkin_list: (input) => withService((service, scope) => service.checkInList(scope, input)),
  checkin_dismiss: (input) => withService((service, scope) => service.checkInDismiss(scope, input)),
  evidence_submit: (input) => withService((service, scope) => service.evidenceSubmit(scope, input)),
  rule_list: (input) => withService((service, scope) => service.ruleList(scope, input)),
  rule_create: (input) =>
    withService((service, scope) => service.command(scope, { _tag: "rule.create", ...input })),
  rule_update: (input) =>
    withService((service, scope) => service.command(scope, { _tag: "rule.update", ...input })),
  rule_delete: (input) =>
    withService((service, scope) => service.command(scope, { _tag: "rule.delete", ...input })),
} satisfies Parameters<typeof DirectorToolkit.toLayer>[0];

export const DirectorToolkitHandlersLive = DirectorToolkit.toLayer(handlers);
