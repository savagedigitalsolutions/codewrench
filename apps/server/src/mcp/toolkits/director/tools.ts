import {
  AgentCheckIn,
  AgentCheckInStatus,
  DirectorEvent,
  DirectorInitiative,
  DirectorInitiativeCreateInput,
  DirectorInitiativeUpdateInput,
  ThreadId,
  DirectorItem,
  DirectorItemCreateInput,
  DirectorItemDirectorAnswerInput,
  DirectorItemId,
  DirectorItemReassignInput,
  DirectorItemUpdateInput,
  DirectorPriority,
  DirectorStandingRule,
  DirectorStandingRuleCreateInput,
  DirectorStandingRuleDeleteInput,
  DirectorStandingRuleScope,
  DirectorStandingRuleUpdateInput,
  IsoDateTime,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/unstable/ai";

import { SessionAction, SessionView } from "../../../director/DirectorSessions.ts";
import * as DirectorMcpService from "../../DirectorMcpService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  DirectorMcpService.DirectorMcpService,
];

const Touched = Schema.Struct({
  initiativeId: Schema.NullOr(Schema.String),
  itemId: Schema.NullOr(Schema.String),
  ruleId: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
  warning: Schema.optional(Schema.String),
});

const BoardStatus = Schema.Struct({
  mode: Schema.String,
  paused: Schema.Boolean,
  hold: Schema.NullOr(Schema.String),
  spentTodayUsd: Schema.Number,
  limits: Schema.Struct({
    globalConcurrency: Schema.Number,
    dailyBudgetUsd: Schema.NullOr(Schema.Number),
  }),
  initiatives: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      detail: Schema.String,
      status: Schema.String,
      priority: Schema.String,
      spentUsd: Schema.Number,
    }),
  ),
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      state: Schema.String,
      initiativeId: Schema.NullOr(Schema.String),
      laneAgentId: Schema.NullOr(Schema.String),
      attempts: Schema.Number,
      maxAttempts: Schema.Number,
      handlingReason: DirectorItem.fields.handlingReason,
      holdReason: Schema.NullOr(Schema.String),
      question: Schema.NullOr(Schema.String),
      lastError: Schema.NullOr(Schema.String),
      requestedByAgentId: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  lanes: Schema.Array(
    Schema.Struct({
      agentId: Schema.String,
      maxConcurrent: Schema.Number,
      paused: Schema.Boolean,
      spentTodayUsd: Schema.Number,
    }),
  ),
});

const directorTool = <Name extends string, Params extends Schema.Top, Success extends Schema.Top>(
  name: Name,
  description: string,
  parameters: Params,
  success: Success,
) =>
  Tool.make(name, {
    description,
    parameters,
    success,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies,
  });

const BoardStatusTool = Tool.make("board_status", {
  description:
    "Director and department owners. Read the Director board: mode, holds, budgets, open outcomes, every open item with its state, agent, attempts, hold reason and any question waiting for Owner, and the lanes. A department owner sees its own lane and the requests it made of other lanes. Read it before planning.",
  success: BoardStatus,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const InitiativeCreateTool = directorTool(
  "initiative_create",
  "Director only. Record an outcome Owner wants, in his words, with an optional priority and deadline. Spending caps must be set by Owner on the board. The kernel then asks you to break it into items.",
  DirectorInitiativeCreateInput,
  Touched,
).annotate(Tool.Destructive, false);

const OutcomeAddTool = directorTool(
  "outcome_add",
  "Director only, in your own interactive conversation with Owner. Use ONLY when Owner asks for multi-step or delegated team work that genuinely belongs on the board: code files his message as an outcome, and your background planner breaks it into items. Do NOT call it for questions, status checks, investigations, board triage/hygiene, quick edits you can resolve immediately in chat, thanks, or chit-chat — answer and handle those directly in chat using board_status, item_inspect, checkin_list, rule_list, and your tools. Pass only a priority or deadline he gave. A repeat of a request already on the board returns that outcome (duplicate true) and adds nothing.",
  Schema.Struct({
    priority: Schema.optional(DirectorPriority),
    deadline: Schema.optional(Schema.NullOr(IsoDateTime)),
  }),
  Schema.Struct({
    initiativeId: Schema.String,
    title: Schema.String,
    duplicate: Schema.Boolean,
    next: Schema.String,
  }),
).annotate(Tool.Destructive, false);

const InitiativeUpdateTool = directorTool(
  "initiative_update",
  "Director only. Change an outcome's title, detail, priority or deadline, or set status paused, active or done. Spending caps must be changed by Owner on the board. Cancelling an outcome cancels its open items, so ask Owner first.",
  DirectorInitiativeUpdateInput,
  Touched,
).annotate(Tool.Destructive, true);

const ItemCreateTool = directorTool(
  "item_create",
  "Director and department owners. Add one piece of work: a short title, a spec the agent can follow alone, the agent (laneAgentId), and acceptance evidence code can check (pr_merged with a PR URL, command that exits 0, url that returns 200 and contains text, file that exists (absolute, ~/ for the home folder, or relative to the project); owner_approval or screenshot when only Owner can judge). Use dependsOn for order and parentItemId for at most 3 helpers per item. Client messages, purchases, secrets, deletes, pricing and approved wording stop for Owner before they start. A department owner files in its own lane (leave laneAgentId out), at most 3 items per wake plus 3 sweep lookups, and may chain a review item after a draft with dependsOn; naming another lane makes it a request to that department (at most 3 open at once). If a review of the same single dependency is already queued in your own lane and project, nothing is created and that item is returned: update it instead of cancelling it. Name which number the work moves via targetNumber (bookings, cash, proposals, clients, delivery time, reliability) or a 'Moves: <number>' line in the spec. Owners may use owner_approval only on hard stops. Required: set jobKind (planning, build, review, copy, research or sweep) so the model guide picks the model, or pass an explicit model pin when Owner asked for a specific one (calls with both omitted are rejected).",
  DirectorItemCreateInput,
  Touched,
).annotate(Tool.Destructive, false);

const ItemAssignTool = directorTool(
  "item_assign",
  "Director only. Give a queued or waiting item to another agent (laneAgentId), or null to unassign it. Pass handoffNote to include context in the receiving agent’s first prompt. Questions waiting for Owner stay waiting.",
  DirectorItemReassignInput,
  Touched,
).annotate(Tool.Destructive, false);

const ItemUpdateTool = directorTool(
  "item_update",
  "Director, or a department owner for its own lane. Change a queued or waiting item: title, spec, acceptance, priority, dependsOn, expectedMinutes, maxAttempts, jobKind or model (null clears a pinned model). Spending caps must be changed by Owner on the board. Changing its title or spec asks Owner again if it is a hard stop. An item in verifying may have only its acceptance corrected; code then checks it again. A pr_merged target must be the pull request's link (https://github.com/<owner>/<repo>/pull/<number>).",
  DirectorItemUpdateInput,
  Touched,
).annotate(Tool.Destructive, false);

const ItemInspectOutput = Schema.Struct({
  item: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    spec: Schema.String,
    state: Schema.String,
    priority: Schema.String,
    initiativeId: Schema.NullOr(Schema.String),
    laneAgentId: Schema.NullOr(Schema.String),
    requestedByAgentId: Schema.NullOr(Schema.String),
    jobKind: Schema.NullOr(Schema.String),
    threadId: Schema.NullOr(Schema.String),
    attempts: Schema.Number,
    maxAttempts: Schema.Number,
    spentUsd: Schema.Number,
    handlingReason: Schema.NullOr(
      Schema.Literals([
        "final_failure",
        "dependency_failed",
        "evidence_blocked",
        "director_triage",
        "director_review",
      ]),
    ),
    holdReason: Schema.NullOr(Schema.String),
    question: Schema.NullOr(Schema.String),
    questionKind: Schema.NullOr(Schema.String),
    questionChoices: Schema.Array(Schema.String),
    questionTimesAsked: Schema.Number,
    ownerAnswer: Schema.NullOr(Schema.String),
    triageCount: Schema.Number,
    directorRecommendation: Schema.NullOr(Schema.String),
    directorChecked: Schema.NullOr(Schema.String),
    stopSecondRead: Schema.NullOr(Schema.Any),
    lastError: Schema.NullOr(Schema.String),
    acceptance: DirectorItem.fields.acceptance,
    dependsOn: Schema.Array(Schema.String),
    createdAt: Schema.String,
    updatedAt: Schema.String,
  }),
  initiative: Schema.NullOr(DirectorInitiative),
  latestWorkerReport: Schema.NullOr(
    Schema.Struct({
      summary: Schema.String,
      at: Schema.String,
      detail: Schema.NullOr(Schema.String),
    }),
  ),
  transcriptTail: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      role: Schema.String,
      createdBy: Schema.String,
      createdAt: Schema.String,
      text: Schema.String,
    }),
  ),
  recentEvents: Schema.Array(DirectorEvent),
  laneCheckIns: Schema.Array(AgentCheckIn),
  applicableStandingRules: Schema.Array(DirectorStandingRule),
});

const ItemInspectTool = directorTool(
  "item_inspect",
  "Director (any item) and department owners (own lane only). Read full diagnostic context for one board item: spec, question, ownerAnswer, triage count, director recommendation, stop second read, initiative details, latest worker report, worker thread transcript tail, recent item events, lane check-ins, and active standing rules. Always inspect before answering or escalating.",
  Schema.Struct({ itemId: DirectorItemId }),
  ItemInspectOutput,
)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ItemAnswerTool = directorTool(
  "item_answer",
  "Director only. Answer a non-hard-stop worker question in director_triage or needs_owner (requeueing the worker with your answer), approve a non-hard-stop internal completion review (decision='approve' -> done), or close it (decision='cancel'). Strictly refuses hard-stop approvals (questionKind='allow' or unapproved hard stops) and owner_approval/screenshot items — those always belong to Owner.",
  DirectorItemDirectorAnswerInput,
  Touched,
).annotate(Tool.Destructive, false);

const ItemEscalateToOwnerTool = directorTool(
  "item_escalate_to_owner",
  "Director, or a department owner for its own lane. Escalate a queued or verifying item to Owner with a plain question, your clear recommendation, a summary of what you already checked, and 2 to 4 short Title Case choices. Use ONLY after inspecting the item and confirming it truly needs Owner (ironclad hard stop or genuine executive judgment).",
  Schema.Struct({
    itemId: DirectorItemId,
    question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
    recommendation: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
    checkedSummary: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000)))),
    kind: Schema.optional(Schema.Literals(["confirm_done", "run_again"])),
    // Loose on purpose: unusable choices still save the question, with default answers.
    choices: Schema.optional(Schema.Array(Schema.String)),
  }),
  Schema.Struct({ ...DirectorItem.fields, warning: Schema.optional(Schema.String) }),
).annotate(Tool.Destructive, false);

const EscalateTool = directorTool(
  "escalate",
  'Director, or a department owner for its own lane. Ask Owner one question about a queued or verifying item; it waits in Needs you until he answers. Prefer item_escalate_to_owner so Owner also sees your recommendation and what you already checked. Only for a decision that is truly his (a client message, a purchase, a secret, deleting data, pricing, approved wording); decide or finish everything else yourself. kind confirm_done when he should judge whether it is done, run_again when he should decide whether to keep going. One clear question, no preamble. A run_again question must include choices: 2 to 4 short answers in Title Case that each stand alone (such as "Release and Send Draft A"); Owner taps one or replies in his own words. Without them the question is saved with "Approve", "Decline" and "Tell Me More" and you get a warning. Asking the same question again unchanged does not ask him twice.',
  Schema.Struct({
    itemId: DirectorItemId,
    question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
    kind: Schema.optional(Schema.Literals(["confirm_done", "run_again"])),
    recommendation: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(1000)))),
    checkedSummary: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000)))),
    // Loose on purpose: unusable choices still save the question, with default answers.
    choices: Schema.optional(Schema.Array(Schema.String)),
  }),
  Schema.Struct({ ...DirectorItem.fields, warning: Schema.optional(Schema.String) }),
).annotate(Tool.Destructive, false);

const CheckInListTool = directorTool(
  "checkin_list",
  "Director (all agents) and department owners (own agent only). List agent check-ins (optionally filtered by agentId, status, or needsOwner) to audit open updates, verify whether issues are already resolved, and clean up stale FYI noise.",
  Schema.Struct({
    agentId: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
    status: Schema.optional(AgentCheckInStatus),
    needsOwner: Schema.optional(Schema.Boolean),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  Schema.Array(AgentCheckIn),
)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const CheckInDismissTool = directorTool(
  "checkin_dismiss",
  "Director only. Dismiss a stale, duplicate, or already-resolved agent check-in with an audit note so it no longer clutters the owner's inbox.",
  Schema.Struct({
    checkInId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
    note: Schema.optional(Schema.String.check(Schema.isMaxLength(2000))),
  }),
  AgentCheckIn,
).annotate(Tool.Destructive, false);

const EvidenceSubmitTool = Tool.make("evidence_submit", {
  description:
    'Director workers only. Call once when your item is finished: summarize what you did and where the evidence is. Finish your turn after reporting; code records its cost then checks the item\'s acceptance evidence. You do not mark it done. If the item needs a decision only Owner makes (a client message, a purchase, a secret, deleting data, pricing, approved wording), pass needsOwner with the one question instead, and you must include choices: 2 to 4 short answers in Title Case, each self-contained (such as "Promo Covers It: Release and Send Draft A"), or it is saved with "Approve", "Decline" and "Tell Me More" and you get a warning; Owner taps one or replies in his own words, and your next run is told his answer. Decide everything else yourself.',
  parameters: Schema.Struct({
    summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
    needsOwner: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000)))),
    // Loose on purpose: unusable choices still save the question, with default answers.
    choices: Schema.optional(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({
    itemId: Schema.String,
    state: Schema.String,
    next: Schema.String,
    warning: Schema.optional(Schema.String),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
}).annotate(Tool.Destructive, false);

export const DirectorToolkit = Toolkit.make(
  directorTool(
    "director_sessions",
    "Director only. List agent sessions with their item, activity and pending requests. To look up a personal session Owner named in this turn, pass its exact thread ID.",
    Schema.Struct({ threadId: Schema.optional(ThreadId) }),
    Schema.Array(SessionView),
  ).annotate(Tool.Readonly, true),
  directorTool(
    "director_session_action",
    "Director only. Resume a stopped session, settle finished work, or archive a finished session. Owner must name a personal thread by ID in this turn.",
    Schema.Struct({ threadId: ThreadId, action: SessionAction }),
    Schema.Struct({ threadId: ThreadId }),
  ),
  BoardStatusTool,
  InitiativeCreateTool,
  OutcomeAddTool,
  InitiativeUpdateTool,
  ItemCreateTool,
  ItemAssignTool,
  ItemUpdateTool,
  ItemInspectTool,
  ItemAnswerTool,
  directorTool(
    "item_close",
    "Director only. Close a failed item, an obsolete/duplicate queued item, or a non-hard-stop needs_owner item with an explicit audit note explaining why. Refuses running/verifying items and unapproved hard stops.",
    Schema.Struct({
      itemId: DirectorItemId,
      note: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
    }),
    Touched,
  ),
  ItemEscalateToOwnerTool,
  EscalateTool,
  CheckInListTool,
  CheckInDismissTool,
  EvidenceSubmitTool,
  directorTool(
    "rule_list",
    "Director and department owners. List standing rules / delegation preferences Owner approved. Department owners see board-wide rules and their own lane's rules only.",
    Schema.Struct({
      scope: Schema.optional(DirectorStandingRuleScope),
      laneAgentId: Schema.optional(Schema.NullOr(Schema.String)),
      activeOnly: Schema.optional(Schema.Boolean),
    }),
    Schema.Array(DirectorStandingRule),
  )
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  directorTool(
    "rule_create",
    "Director only. Record a standing rule / delegation preference (board-wide or for one lane) so workers, the planner, and the stop-check second read follow it instead of re-asking Owner. Standing rules never override ironclad hard-stop rules.",
    DirectorStandingRuleCreateInput,
    Touched,
  ).annotate(Tool.Destructive, false),
  directorTool(
    "rule_update",
    "Director only. Edit a standing rule's text, scope, lane, or active flag.",
    DirectorStandingRuleUpdateInput,
    Touched,
  ).annotate(Tool.Destructive, false),
  directorTool(
    "rule_delete",
    "Director only. Delete a standing rule permanently.",
    DirectorStandingRuleDeleteInput,
    Touched,
  ).annotate(Tool.Destructive, true),
);
