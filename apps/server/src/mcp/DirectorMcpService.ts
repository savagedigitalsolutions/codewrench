import {
  DIRECTOR_MAX_QUESTION_CHOICES,
  OrchestratorMcpFailure,
  ThreadId,
  type AgentCheckIn,
  type AgentCheckInStatus,
  type DirectorBoard,
  type DirectorBoardError,
  type DirectorCommand,
  type DirectorEvent,
  type DirectorInitiative,
  type DirectorItem,
  type DirectorItemId,
  type DirectorStandingRule,
  type DirectorStandingRuleScope,
  isDirectorPlannerThread,
  isDirectorWakeThread,
  isDirectorWorkerThread,
  type DirectorPriority,
} from "@t3tools/contracts";
import { titleCaseLabel } from "@t3tools/shared/calmInbox";
import { outcomeFromText } from "@t3tools/shared/director2Board";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as AgentDirector from "../agents/AgentDirector.ts";
import { privateSources } from "../agents/agentBriefFacts.ts";
import * as AgentGoals from "../agents/AgentGoals.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as Sessions from "../director/DirectorSessions.ts";
import { directorItemIdOfThread } from "../director/DirectorDispatch.ts";
import { classifyDirectorMessage } from "../director/DirectorFrontDoor.ts";
import { isClaudeAccount, isClaudeOnlyLane, privateLaneIds } from "../director/ClaudeOnlyLanes.ts";
import { itemStopCheck } from "../director/DirectorPolicy.ts";
import * as Evidence from "../director/Evidence.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as DirectorChatRequest from "./DirectorChatRequest.ts";
import { holdsOrchestration, type McpInvocationScope } from "./McpInvocationContext.ts";

/** A compact board for the Director's own reading: open work and the last few finished items. */
export interface DirectorBoardStatus {
  readonly mode: string;
  readonly paused: boolean;
  readonly hold: string | null;
  readonly spentTodayUsd: number;
  readonly limits: {
    readonly globalConcurrency: number;
    readonly dailyBudgetUsd: number | null;
  };
  readonly initiatives: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly detail: string;
    readonly status: string;
    readonly priority: string;
    readonly spentUsd: number;
  }>;
  readonly items: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly state: string;
    readonly initiativeId: string | null;
    readonly laneAgentId: string | null;
    readonly attempts: number;
    readonly maxAttempts: number;
    readonly handlingReason?: DirectorItem["handlingReason"];
    readonly holdReason: string | null;
    readonly question: string | null;
    readonly lastError: string | null;
    /** The department owner that asked this lane for the item. */
    readonly requestedByAgentId?: string | null;
  }>;
  readonly lanes: ReadonlyArray<{
    readonly agentId: string;
    readonly maxConcurrent: number;
    readonly paused: boolean;
    readonly spentTodayUsd: number;
  }>;
}

const RECENT_FINISHED = 10;

/** What `outcome_add` filed from the owner's message. */
export interface DirectorOutcomeAdded {
  readonly initiativeId: string;
  readonly title: string;
  /** The same request was already on the board (from Today's box or an earlier turn). */
  readonly duplicate: boolean;
  readonly next: string;
}

/** One trimmed message from a worker thread transcript for `item_inspect`. */
export interface DirectorInspectTranscriptMessage {
  readonly id: string;
  readonly role: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly text: string;
}

/** Rich diagnostic snapshot returned by `item_inspect`. */
export interface DirectorItemInspection {
  readonly item: {
    readonly id: string;
    readonly title: string;
    readonly spec: string;
    readonly state: string;
    readonly priority: string;
    readonly initiativeId: string | null;
    readonly laneAgentId: string | null;
    readonly requestedByAgentId: string | null;
    readonly jobKind: string | null;
    readonly threadId: string | null;
    readonly attempts: number;
    readonly maxAttempts: number;
    readonly spentUsd: number;
    readonly handlingReason: Exclude<DirectorItem["handlingReason"], undefined> | null;
    readonly holdReason: string | null;
    readonly question: string | null;
    readonly questionKind: string | null;
    readonly questionChoices: ReadonlyArray<string>;
    readonly questionTimesAsked: number;
    readonly ownerAnswer: string | null;
    readonly triageCount: number;
    readonly directorRecommendation: string | null;
    readonly directorChecked: string | null;
    readonly stopSecondRead: DirectorItem["stopSecondRead"] | null;
    readonly lastError: string | null;
    readonly acceptance: DirectorItem["acceptance"];
    readonly dependsOn: ReadonlyArray<string>;
    readonly createdAt: string;
    readonly updatedAt: string;
  };
  readonly initiative: DirectorInitiative | null;
  readonly latestWorkerReport: {
    readonly summary: string;
    readonly at: string;
    readonly detail: string | null;
  } | null;
  readonly transcriptTail: ReadonlyArray<DirectorInspectTranscriptMessage>;
  readonly recentEvents: ReadonlyArray<DirectorEvent>;
  readonly laneCheckIns: ReadonlyArray<AgentCheckIn>;
  readonly applicableStandingRules: ReadonlyArray<DirectorStandingRule>;
}

/**
 * Board changes for the Director and, within their own lane, for department owners; and the one
 * call a worker makes about its own item.
 */
export class DirectorMcpService extends Context.Service<
  DirectorMcpService,
  {
    readonly sessions: (
      scope: McpInvocationScope,
      id?: ThreadId,
    ) => ReturnType<Sessions.DirectorSessions["Service"]["list"]>;
    readonly sessionAction: (
      scope: McpInvocationScope,
      id: ThreadId,
      action: typeof Sessions.SessionAction.Type,
    ) => ReturnType<Sessions.DirectorSessions["Service"]["act"]>;
    readonly boardStatus: (
      scope: McpInvocationScope,
    ) => Effect.Effect<DirectorBoardStatus, OrchestratorMcpFailure>;
    /** Lists standing rules visible to the caller (Director: all; department owner: board + own lane). */
    readonly ruleList: (
      scope: McpInvocationScope,
      input?: {
        readonly scope?: DirectorStandingRuleScope | undefined;
        readonly laneAgentId?: string | null | undefined;
        readonly activeOnly?: boolean | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<DirectorStandingRule>, OrchestratorMcpFailure>;
    /** Runs a board command as the caller may; returns the item, initiative, or rule it touched. */
    readonly command: (
      scope: McpInvocationScope,
      command: DirectorCommand,
    ) => Effect.Effect<
      {
        readonly initiativeId: string | null;
        readonly itemId: string | null;
        readonly ruleId?: string;
        readonly message?: string;
        readonly warning?: string;
      },
      OrchestratorMcpFailure
    >;
    /**
     * Files the owner's own message in the Director's conversation as an outcome, the same path as
     * Today's box. Refuses a question or chit-chat, and returns the existing outcome for a repeat.
     */
    readonly outcomeAdd: (
      scope: McpInvocationScope,
      input: {
        readonly priority?: DirectorPriority | undefined;
        readonly deadline?: string | null | undefined;
      },
    ) => Effect.Effect<DirectorOutcomeAdded, OrchestratorMcpFailure>;
    /** Inspects one item in full detail (transcript tail, events, check-ins, standing rules). */
    readonly itemInspect: (
      scope: McpInvocationScope,
      itemId: DirectorItemId,
    ) => Effect.Effect<DirectorItemInspection, OrchestratorMcpFailure>;
    /** Director answers, approves, or closes a non-hard-stop triaged/review/waiting item. */
    readonly itemAnswer: (
      scope: McpInvocationScope,
      input: {
        readonly itemId: DirectorItemId;
        readonly answer: string;
        readonly decision?: "answer" | "approve" | "cancel" | undefined;
        readonly note?: string | null | undefined;
      },
    ) => Effect.Effect<
      { readonly initiativeId: string | null; readonly itemId: string | null },
      OrchestratorMcpFailure
    >;
    readonly escalate: (
      scope: McpInvocationScope,
      input: {
        readonly itemId: DirectorItemId;
        readonly question: string;
        readonly kind: "confirm_done" | "run_again";
        /**
         * 2 to 4 for run_again, else the defaults are used with a warning; a confirm_done card
         * has its own answers.
         */
        readonly choices?: ReadonlyArray<string> | undefined;
        /** Director's clear recommendation when escalating to Owner. */
        readonly recommendation?: string | null | undefined;
        /** What the Director already verified before escalating. */
        readonly checkedSummary?: string | null | undefined;
      },
    ) => Effect.Effect<DirectorItem & { readonly warning?: string }, OrchestratorMcpFailure>;
    /** Lists agent check-ins (Director sees all; department owners see their own). */
    readonly checkInList: (
      scope: McpInvocationScope,
      input?: {
        readonly agentId?: string | undefined;
        readonly status?: AgentCheckInStatus | undefined;
        readonly needsOwner?: boolean | undefined;
        readonly limit?: number | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<AgentCheckIn>, OrchestratorMcpFailure>;
    /** Director dismisses a resolved or stale agent check-in with an audit note. */
    readonly checkInDismiss: (
      scope: McpInvocationScope,
      input: {
        readonly checkInId: string;
        readonly note?: string | undefined;
      },
    ) => Effect.Effect<AgentCheckIn, OrchestratorMcpFailure>;
    /** The worker says it finished (code then checks the evidence), or that it needs Owner. */
    readonly evidenceSubmit: (
      scope: McpInvocationScope,
      input: {
        readonly summary: string;
        readonly needsOwner?: string | null | undefined;
        readonly choices?: ReadonlyArray<string> | undefined;
      },
    ) => Effect.Effect<
      {
        readonly itemId: string;
        readonly state: string;
        readonly next: string;
        readonly warning?: string;
      },
      OrchestratorMcpFailure
    >;
  }
>()("t3/mcp/DirectorMcpService") {}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

/** The answers a question saved without usable choices offers, so the ask is never lost. */
const DEFAULT_QUESTION_CHOICES = ["Approve", "Decline", "Tell Me More"] as const;
const MAX_CHOICE_LENGTH = 200;

/**
 * Title Case for one answer choice that leaves alone words Title Case would mangle: inner
 * capitals ("iPhone"), dots ("example.com"), underscores ("item_ab12") and digits.
 */
export const choiceLabel = (choice: string) => {
  const kept = choice.split(" ");
  const cased = titleCaseLabel(choice).split(" ");
  return cased.length === kept.length
    ? cased
        .map((word, index) => {
          const original = kept[index] ?? word;
          return /[a-z][A-Z]|[._\d]/.test(original) ? original : word;
        })
        .join(" ")
    : titleCaseLabel(choice);
};

/**
 * The answers a question to Owner offers: 2 to 4 distinct, in Title Case. A question sent with
 * missing or unusable choices is still saved, with the default answers and a warning back to the
 * caller, because a refused ask leaves the item running with nobody asked.
 */
const answerChoicesFor = (raw: ReadonlyArray<string>) => {
  const choices = [
    ...new Map(
      raw
        .map((choice) => choiceLabel(choice.replace(/\s+/g, " ").trim()))
        .filter(Boolean)
        .map((choice) => [choice.toLowerCase(), choice] as const),
    ).values(),
  ];
  return choices.length >= 2 &&
    choices.length <= DIRECTOR_MAX_QUESTION_CHOICES &&
    choices.every((choice) => choice.length <= MAX_CHOICE_LENGTH)
    ? { choices, warning: null }
    : {
        choices: [...DEFAULT_QUESTION_CHOICES],
        warning: `The question was saved with the default answers (${DEFAULT_QUESTION_CHOICES.join(", ")}) because it needs 2 to ${DIRECTOR_MAX_QUESTION_CHOICES} different answer choices, each short and in Title Case (such as "Release and Send Draft A", "Hold It"). Next time send choices that fit the question.`,
      };
};

const boardFailure = (error: DirectorBoardError) =>
  failure(
    error.reason === "not_found"
      ? "task_not_found"
      : error.reason === "storage"
        ? "orchestration_error"
        : "invalid_request",
    error.message,
  );

interface OwnerCaller {
  readonly role: "owner";
  readonly board: DirectorBoard;
  readonly agentId: string;
  readonly threadId: string;
}
type Caller = { readonly role: "director"; readonly board: DirectorBoard } | OwnerCaller;

// Keep transcripts and private work out of external callers, including the Director.
// The authenticated provider is checked separately when the caller is resolved.
const canReadLane = (caller: Caller, lane: string | null | undefined) =>
  !isClaudeOnlyLane(lane) || (caller.role === "owner" && caller.agentId === lane);

const privateDenied = () => failure("capability_denied", "This work stays with its local owner.");

const canReadItem = (
  caller: Caller,
  item: Pick<DirectorItem, "laneAgentId" | "requestedByAgentId">,
) => canReadLane(caller, item.laneAgentId) && canReadLane(caller, item.requestedByAgentId);

const make = Effect.gen(function* () {
  const sessions = yield* Sessions.DirectorSessions;
  const store = yield* DirectorStore.DirectorStore;
  const evidence = yield* Evidence.Evidence;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const chat = yield* DirectorChatRequest.DirectorChatRequest;
  const threadsOpt = yield* Effect.serviceOption(ThreadManagementService.ThreadManagementService);
  const goalsOpt = yield* Effect.serviceOption(AgentGoals.AgentGoals);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const directorOpt = yield* Effect.serviceOption(AgentDirector.AgentDirector);
  // The board window omits older completed work. Never infer public access from absence.
  const hiddenItem = (caller: Caller, id: DirectorItemId) =>
    Effect.gen(function* () {
      const record =
        caller.board.items.find((item) => item.id === id) ??
        (yield* store.inspectItem(id).pipe(Effect.mapError(boardFailure))).item;
      return !canReadItem(caller, record);
    });

  /**
   * Who is calling: the Director agent, a department owner (an agent with an organisation entry
   * that is not the Director), or nobody the board answers. Workers have their own call.
   */
  const resolveCaller = (scope: McpInvocationScope) =>
    Effect.gen(function* () {
      if (!holdsOrchestration(scope))
        return yield* failure(
          "capability_denied",
          "This MCP credential does not grant orchestration capabilities.",
        );
      // A goal wake thread speaks for its agent; item workers only report.
      if (isDirectorWorkerThread(scope.threadId) && !isDirectorWakeThread(scope.threadId))
        return yield* failure(
          "capability_denied",
          "Director workers cannot change the board. Report with evidence_submit instead.",
        );
      const board = yield* store.board.pipe(Effect.mapError(boardFailure));
      const readFailure = () => failure("orchestration_error", "Could not read agents.");
      const owner = yield* agents.threadAgent(scope.threadId).pipe(Effect.mapError(readFailure));
      if (owner !== null && !owner.archived) {
        if (isClaudeOnlyLane(owner.agentId) && !isClaudeAccount(scope.providerInstanceId))
          return yield* privateDenied();
        if (board.directorAgentId !== null && owner.agentId === board.directorAgentId)
          return { role: "director", board } satisfies Caller;
        const agent = yield* agents.read(owner.agentId).pipe(Effect.mapError(readFailure));
        if (agent.profile.org !== undefined && !agent.archivedAt)
          return {
            role: "owner",
            board,
            agentId: owner.agentId,
            threadId: scope.threadId,
          } satisfies Caller;
      }
      return yield* failure(
        "capability_denied",
        "Only the Director agent and department owners can use the Director board. Owner chooses the Director on the board; department owners come from the organisation file.",
      );
    });

  const ownerDenied = (what: string) =>
    failure(
      "capability_denied",
      `Department owners cannot ${what}. Ask the Director with an item in its lane, or escalate.`,
    );

  /** An owner works on its own lane's items only. */
  const ownLaneItem = (caller: OwnerCaller, itemId: DirectorItemId) =>
    Effect.gen(function* () {
      const item = caller.board.items.find((candidate) => candidate.id === itemId);
      if (item === undefined) return yield* failure("task_not_found", `No open item ${itemId}.`);
      if (item.laneAgentId !== caller.agentId)
        return yield* failure(
          "capability_denied",
          `${itemId} is in ${item.laneAgentId ?? "no"} lane. Department owners change only their own lane's items.`,
        );
      return item;
    });

  /**
   * the owner's approval as acceptance is for work only he can judge: an owner may ask for it only on
   * an item that is a hard stop (client messages, purchases, secrets, deletes, pricing, wording).
   */
  const checkOwnerApproval = (
    acceptance: ReadonlyArray<{ readonly kind: string }> | undefined,
    title: string,
    spec: string,
  ) =>
    acceptance?.some((spec) => spec.kind === "owner_approval") &&
    itemStopCheck({ title, spec }) === null
      ? Effect.fail(
          failure(
            "capability_denied",
            "Department owners cannot make the owner's approval the acceptance for this item: it is not a decision only he makes. Use evidence code can check (pr_merged, command, url, file, source_cleared).",
          ),
        )
      : Effect.void;

  const boardStatus: DirectorMcpService["Service"]["boardStatus"] = (scope) =>
    resolveCaller(scope).pipe(
      Effect.map((caller) => {
        const { board } = caller;
        const hiddenInitiatives = new Set(
          board.items.filter((item) => !canReadItem(caller, item)).map((item) => item.initiativeId),
        );
        const visible = board.items.filter(
          (item) =>
            canReadItem(caller, item) &&
            (caller.role === "director" ||
              item.laneAgentId === caller.agentId ||
              item.requestedByAgentId === caller.agentId),
        );
        const open = visible.filter(
          (item) => item.state !== "done" && item.state !== "failed" && item.state !== "cancelled",
        );
        const finished = visible.filter((item) => !open.includes(item)).slice(0, RECENT_FINISHED);
        return {
          mode: board.mode,
          paused: board.paused,
          hold: board.hold,
          spentTodayUsd: board.spentTodayUsd,
          limits: {
            globalConcurrency: board.limits.globalConcurrency,
            dailyBudgetUsd: board.limits.dailyBudgetUsd,
          },
          initiatives: board.initiatives
            .filter(
              (initiative) =>
                !hiddenInitiatives.has(initiative.id) &&
                (initiative.status === "active" || initiative.status === "paused"),
            )
            .map(({ id, title, detail, status, priority, spentUsd }) => ({
              id,
              title,
              detail,
              status,
              priority,
              spentUsd,
            })),
          items: [...open, ...finished].map((item) => ({
            id: item.id,
            title: item.title,
            state: item.state,
            initiativeId: item.initiativeId,
            laneAgentId: item.laneAgentId,
            attempts: item.attempts,
            maxAttempts: item.maxAttempts,
            // Omit, never `undefined`: MCP structured content must be valid JSON, and an
            // explicit undefined fails it, so board_status became an internal error.
            ...(item.handlingReason ? { handlingReason: item.handlingReason } : {}),
            holdReason: item.holdReason,
            question: item.question,
            lastError: item.lastError,
            ...(item.requestedByAgentId ? { requestedByAgentId: item.requestedByAgentId } : {}),
          })),
          lanes: board.lanes
            .filter((lane) => caller.role === "director" || lane.agentId === caller.agentId)
            .map(({ agentId, maxConcurrent, paused, spentTodayUsd }) => ({
              agentId,
              maxConcurrent,
              paused,
              spentTodayUsd,
            })),
        };
      }),
    );

  const ownerCommand = (caller: OwnerCaller, input: DirectorCommand) =>
    Effect.gen(function* () {
      const filer = { agentId: caller.agentId, threadId: caller.threadId };
      switch (input._tag) {
        case "item.create": {
          if (input.parentItemId) yield* ownLaneItem(caller, input.parentItemId);
          yield* checkOwnerApproval(input.acceptance, input.title, input.spec);
          // Without a lane the item is the owner's own; another lane makes it a request.
          return yield* store.command(
            { ...input, laneAgentId: input.laneAgentId ?? caller.agentId },
            "director",
            filer,
          );
        }
        case "item.update": {
          const item = yield* ownLaneItem(caller, input.itemId);
          yield* checkOwnerApproval(
            input.acceptance,
            input.title ?? item.title,
            input.spec ?? item.spec,
          );
          return yield* store.command(input, "director", filer);
        }
        case "item.cancel": {
          yield* ownLaneItem(caller, input.itemId);
          return yield* store.command(input, "director", filer);
        }
        case "item.reassign":
          return yield* ownerDenied("assign or reassign items");
        case "initiative.create":
        case "initiative.update":
          return yield* ownerDenied("create or change outcomes");
        case "rule.create":
        case "rule.update":
        case "rule.delete":
          return yield* ownerDenied("create, update or delete standing rules");
        default:
          return yield* ownerDenied("change the board's settings, lanes or other items");
      }
    });

  const ruleList: DirectorMcpService["Service"]["ruleList"] = (scope, input) =>
    resolveCaller(scope).pipe(
      Effect.map((caller) => {
        const visible =
          caller.role === "director"
            ? caller.board.standingRules
            : caller.board.standingRules.filter(
                (rule) =>
                  rule.scope === "board" ||
                  (rule.scope === "lane" && rule.laneAgentId === caller.agentId),
              );
        return visible.filter((rule) => {
          if (!canReadLane(caller, rule.laneAgentId)) return false;
          if (input?.activeOnly === true && !rule.active) return false;
          if (input?.scope !== undefined && rule.scope !== input.scope) return false;
          if (input?.laneAgentId !== undefined && rule.laneAgentId !== input.laneAgentId)
            return false;
          return true;
        });
      }),
    );

  const command: DirectorMcpService["Service"]["command"] = (scope, input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCaller(scope);
      if (
        input._tag !== "item.create" &&
        "laneAgentId" in input &&
        !canReadLane(caller, input.laneAgentId)
      )
        return yield* privateDenied();
      if ("ruleId" in input) {
        const rule = caller.board.standingRules.find((candidate) => candidate.id === input.ruleId);
        if (rule && !canReadLane(caller, rule.laneAgentId)) return yield* privateDenied();
      }
      if ("itemId" in input && (yield* hiddenItem(caller, input.itemId)))
        return yield* privateDenied();
      if (
        "parentItemId" in input &&
        input.parentItemId &&
        (yield* hiddenItem(caller, input.parentItemId))
      )
        return yield* privateDenied();
      if (
        caller.role === "owner" &&
        isClaudeOnlyLane(caller.agentId) &&
        "laneAgentId" in input &&
        input.laneAgentId !== undefined &&
        input.laneAgentId !== caller.agentId &&
        !(input._tag === "item.create" && input.laneAgentId === null)
      )
        return yield* privateDenied();
      if ("budgetCapUsd" in input && input.budgetCapUsd !== undefined)
        return yield* failure(
          "capability_denied",
          "Only Owner can set or change spending caps on the board.",
        );
      const result =
        caller.role === "director"
          ? yield* store.command(input, "director").pipe(Effect.mapError(boardFailure))
          : yield* ownerCommand(caller, input).pipe(
              Effect.mapError((error) =>
                error._tag === "DirectorBoardError" ? boardFailure(error) : error,
              ),
            );
      return {
        initiativeId: result.initiativeId,
        itemId: result.itemId,
        ...(result.ruleId !== undefined && result.ruleId !== null ? { ruleId: result.ruleId } : {}),
        ...(result.message !== undefined ? { message: result.message } : {}),
        ...(result.warning !== undefined ? { warning: result.warning } : {}),
      };
    });

  const outcomeAdd: DirectorMcpService["Service"]["outcomeAdd"] = (scope, input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCaller(scope);
      if (caller.role !== "director") return yield* ownerDenied("create or change outcomes");
      if (isDirectorWakeThread(scope.threadId) || isDirectorPlannerThread(scope.threadId))
        return yield* failure(
          "capability_denied",
          "outcome_add files the owner's request from the Director's own interactive conversation, not a wake or background planner turn.",
        );
      const request = yield* chat.latestOwnerRequest(scope.threadId);
      if (request === null)
        return yield* failure(
          "invalid_request",
          "No message from Owner in this turn. outcome_add files what he wrote to you here; for an outcome from anywhere else use initiative_create.",
        );
      const kind = classifyDirectorMessage(request.text);
      if (kind !== "work")
        return yield* failure(
          "invalid_request",
          kind === "question"
            ? "the owner's message reads as a question, not work. Answer it in chat; nothing was added."
            : "the owner's message is conversation, not work. Reply in chat; nothing was added.",
        );
      const before = new Set(caller.board.initiatives.map((initiative) => initiative.id));
      const outcome = outcomeFromText(request.text);
      const result = yield* store
        .command(
          {
            ...outcome,
            ...(input.priority === undefined ? {} : { priority: input.priority }),
            ...(input.deadline == null ? {} : { deadline: input.deadline }),
          },
          "director",
        )
        .pipe(Effect.mapError(boardFailure));
      const initiativeId = result.initiativeId;
      if (initiativeId === null)
        return yield* failure("orchestration_error", "The outcome was not recorded.");
      const duplicate = before.has(initiativeId);
      return {
        initiativeId,
        title: result.board.initiatives.find((i) => i.id === initiativeId)?.title ?? outcome.title,
        duplicate,
        next: duplicate
          ? "This request is already on the board as that outcome; nothing new was added. Tell Owner in one line."
          : "Added to the board. The kernel asks you to break it into items next; confirm to Owner in one line and finish this turn.",
      };
    });

  const itemInspect: DirectorMcpService["Service"]["itemInspect"] = (scope, itemId) =>
    Effect.gen(function* () {
      const caller = yield* resolveCaller(scope);
      const inspected = yield* store.inspectItem(itemId).pipe(Effect.mapError(boardFailure));
      const { item, initiative, recentEvents, standingRules } = inspected;
      if (!canReadItem(caller, item)) return yield* privateDenied();
      const privateInitiative =
        initiative &&
        caller.board.items.some(
          (other) => other.initiativeId === initiative.id && !canReadItem(caller, other),
        );
      if (
        caller.role === "owner" &&
        item.laneAgentId !== caller.agentId &&
        item.requestedByAgentId !== caller.agentId
      )
        return yield* failure(
          "capability_denied",
          `${itemId} is in ${item.laneAgentId ?? "no"} lane. Department owners can inspect only their own lane's items.`,
        );
      let transcriptTail: ReadonlyArray<DirectorInspectTranscriptMessage> = [];
      if (item.threadId !== null && Option.isSome(threadsOpt)) {
        const records = yield* threadsOpt.value
          .getThreadRecords(ThreadId.make(item.threadId), ["messages"])
          .pipe(Effect.orElseSucceed(() => null));
        if (records !== null) {
          transcriptTail = records.messages
            .filter((message) => message.text.trim().length > 0)
            .toSorted(
              (left, right) =>
                DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
            )
            .slice(-8)
            .map((message) => ({
              id: message.id,
              role: message.role,
              createdBy: message.createdBy,
              createdAt: DateTime.formatIso(message.createdAt),
              text: message.text.length > 1500 ? `${message.text.slice(0, 1500)}…` : message.text,
            }));
        }
      }
      let laneCheckIns: ReadonlyArray<AgentCheckIn> = [];
      if (item.laneAgentId !== null && Option.isSome(goalsOpt)) {
        const page = yield* goalsOpt.value
          .listCheckIns({ agentId: item.laneAgentId, limit: 10 })
          .pipe(Effect.orElseSucceed(() => ({ checkIns: [], nextCursor: null })));
        laneCheckIns = page.checkIns;
      }
      const reportEvent = recentEvents.find((event) => event.kind === "item.reported");
      const applicableStandingRules = standingRules.filter(
        (rule) =>
          rule.active &&
          (rule.scope === "board" ||
            (rule.scope === "lane" &&
              item.laneAgentId !== null &&
              rule.laneAgentId === item.laneAgentId)),
      );
      return {
        item: {
          id: item.id,
          title: item.title,
          spec: item.spec,
          state: item.state,
          priority: item.priority,
          initiativeId: item.initiativeId,
          laneAgentId: item.laneAgentId,
          requestedByAgentId: item.requestedByAgentId ?? null,
          jobKind: item.jobKind ?? null,
          threadId: item.threadId,
          attempts: item.attempts,
          maxAttempts: item.maxAttempts,
          spentUsd: item.costUsd,
          handlingReason: item.handlingReason ?? null,
          holdReason: item.holdReason,
          question: item.question,
          questionKind: item.questionKind,
          questionChoices: item.questionChoices ?? [],
          questionTimesAsked: item.questionTimesAsked ?? 0,
          ownerAnswer: item.ownerAnswer ?? null,
          triageCount: item.triageCount ?? 0,
          directorRecommendation: item.directorRecommendation ?? null,
          directorChecked: item.directorChecked ?? null,
          stopSecondRead: item.stopSecondRead ?? null,
          lastError: item.lastError,
          acceptance: item.acceptance,
          dependsOn: item.dependsOn,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        },
        initiative: privateInitiative ? null : initiative,
        latestWorkerReport:
          reportEvent === undefined
            ? null
            : {
                summary: reportEvent.summary,
                at: reportEvent.at,
                detail: reportEvent.detail,
              },
        transcriptTail,
        recentEvents,
        laneCheckIns,
        applicableStandingRules,
      };
    });

  const itemAnswer: DirectorMcpService["Service"]["itemAnswer"] = (scope, input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCaller(scope);
      if (caller.role !== "director")
        return yield* ownerDenied("answer or approve items on behalf of the Director");
      if (yield* hiddenItem(caller, input.itemId)) return yield* privateDenied();
      const result = yield* store
        .command(
          {
            _tag: "item.director_answer",
            itemId: input.itemId,
            answer: input.answer,
            ...(input.decision === undefined ? {} : { decision: input.decision }),
            ...(input.note == null ? {} : { note: input.note }),
          },
          "director",
        )
        .pipe(Effect.mapError(boardFailure));
      return { initiativeId: result.initiativeId, itemId: result.itemId };
    });

  const escalate: DirectorMcpService["Service"]["escalate"] = (scope, input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCaller(scope);
      if (yield* hiddenItem(caller, input.itemId)) return yield* privateDenied();
      if (caller.role === "owner") yield* ownLaneItem(caller, input.itemId);
      // A confirm_done card has its own answers (Looks Done, Run It Again, Cancel).
      const answers =
        input.kind === "run_again"
          ? answerChoicesFor(input.choices ?? [])
          : { choices: [], warning: null };
      const item = yield* store
        .escalate({
          itemId: input.itemId,
          question: input.question,
          kind: input.kind,
          choices: answers.choices,
          ...(input.recommendation === undefined ? {} : { recommendation: input.recommendation }),
          ...(input.checkedSummary === undefined ? {} : { checkedSummary: input.checkedSummary }),
          actor: "director",
        })
        .pipe(Effect.mapError(boardFailure));
      return answers.warning === null ? item : { ...item, warning: answers.warning };
    });

  const checkInList: DirectorMcpService["Service"]["checkInList"] = (scope, input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCaller(scope);
      if (Option.isNone(goalsOpt))
        return yield* failure("orchestration_error", "Agent check-ins are not available.");
      const agentId = caller.role === "owner" ? caller.agentId : input?.agentId;
      const page = yield* goalsOpt.value
        .listCheckIns(
          {
            ...(agentId === undefined ? {} : { agentId }),
            ...(input?.status === undefined ? {} : { status: input.status }),
            ...(input?.needsOwner === undefined ? {} : { needsOwner: input.needsOwner }),
            limit: input?.limit ?? 25,
          },
          privateLaneIds.filter((id) => !canReadLane(caller, id)),
        )
        .pipe(
          Effect.mapError((error) =>
            failure("orchestration_error", `Could not list check-ins (${error.reason}).`),
          ),
        );
      return page.checkIns.filter((check) => canReadLane(caller, check.agentId));
    });

  const checkInDismiss: DirectorMcpService["Service"]["checkInDismiss"] = (scope, input) =>
    Effect.gen(function* () {
      const caller = yield* resolveCaller(scope);
      if (caller.role !== "director") return yield* ownerDenied("dismiss agent check-ins");
      if (Option.isNone(goalsOpt))
        return yield* failure("orchestration_error", "Agent check-ins are not available.");
      const note = input.note?.trim() || "Dismissed by Director";
      return yield* goalsOpt.value
        .reviewCheckIn(
          {
            id: input.checkInId,
            action: "dismiss",
            note,
          },
          (id) => canReadLane(caller, id),
        )
        .pipe(
          Effect.mapError((error) =>
            failure(
              error.reason === "checkin_not_found" ? "task_not_found" : "invalid_request",
              `Could not dismiss check-in (${error.reason}).`,
            ),
          ),
        );
    });

  const evidenceSubmit: DirectorMcpService["Service"]["evidenceSubmit"] = (scope, input) =>
    Effect.gen(function* () {
      const itemId = holdsOrchestration(scope) ? directorItemIdOfThread(scope.threadId) : null;
      if (itemId === null)
        return yield* failure(
          "capability_denied",
          "evidence_submit is for Director workers, about the item their conversation was started for.",
        );
      const needsOwner = input.needsOwner?.trim() || null;
      if (needsOwner === null) {
        const item = yield* store.workerEvidence(itemId).pipe(Effect.mapError(boardFailure));
        // Only explicit files are safe to check early. The kernel still verifies the full
        // acceptance list after the run ends, including any files that changed since submission.
        const files = item.acceptance.filter((spec) => spec.kind === "file");
        if (item.state === "running" && files.length > 0) {
          const result = yield* evidence.check({ acceptance: files, projectId: item.projectId });
          if (result.verdict === "fail")
            return yield* failure(
              "invalid_request",
              `Report not saved. ${result.detail} Write the missing evidence and retry evidence_submit in this turn before finishing.`,
            );
        }
      }
      const answers =
        needsOwner === null
          ? { choices: [], warning: null }
          : answerChoicesFor(input.choices ?? []);
      const item = yield* store
        .workerReport({ itemId, summary: input.summary, needsOwner, choices: answers.choices })
        .pipe(Effect.mapError(boardFailure));
      return {
        itemId,
        state: item.state,
        next:
          needsOwner === null
            ? "Report saved. Finish your turn so its cost is recorded and code can check the evidence."
            : "Question saved. Finish your turn so its cost is recorded and the question can go to Owner.",
        ...(answers.warning === null ? {} : { warning: answers.warning }),
      };
    });

  const sessionBoard = (scope: McpInvocationScope) =>
    resolveCaller(scope).pipe(
      Effect.flatMap((caller) =>
        caller.role === "director" && scope.capabilities.has("orchestration")
          ? Effect.succeed(caller.board)
          : Effect.fail(
              failure(
                "capability_denied",
                "Only the Director with Other Conversations enabled can manage sessions.",
              ),
            ),
      ),
    );
  // Session titles, pending requests and resume actions also belong to the private owner.
  const sessionAccess = (scope: McpInvocationScope) =>
    Effect.gen(function* () {
      const board = yield* sessionBoard(scope);
      const all = yield* agents.list.pipe(
        Effect.mapError(() => failure("orchestration_error", "Could not read agents.")),
      );
      const unavailable = () =>
        failure("orchestration_error", "Could not verify session ownership.");
      const director = Option.isSome(directorOpt)
        ? yield* directorOpt.value.snapshot.pipe(Effect.mapError(unavailable))
        : null;
      const shells = Option.isSome(threadsOpt)
        ? (yield* threadsOpt.value
            .getShellSnapshot({ location: "active" })
            .pipe(Effect.mapError(unavailable))).threads
        : [];
      if (Option.isNone(sql)) return yield* unavailable();
      const privateRecords = yield* privateSources(sql.value, all, director, shells).pipe(
        Effect.mapError(unavailable),
      );
      const allowed = (id: ThreadId) => !privateRecords.thread(id);
      return { board, allowed };
    });
  return DirectorMcpService.of({
    sessions: (scope, id) =>
      Effect.gen(function* () {
        const { board, allowed } = yield* sessionAccess(scope);
        if (id && !allowed(id)) return [];
        const views = yield* sessions.list(board, scope.threadId, id);
        return views.filter((view) => allowed(view.threadId));
      }),
    sessionAction: (scope, id, action) =>
      Effect.gen(function* () {
        const { board, allowed } = yield* sessionAccess(scope);
        if (!allowed(id)) return yield* privateDenied();
        yield* sessions.act(board, scope.threadId, id, action);
      }),
    boardStatus,
    ruleList,
    command,
    outcomeAdd,
    itemInspect,
    itemAnswer,
    escalate,
    checkInList,
    checkInDismiss,
    evidenceSubmit,
  });
});

export const layer = Layer.effect(DirectorMcpService, make);
