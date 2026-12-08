import {
  VoiceConversationError,
  type AgentApproval,
  DirectorBoard,
  DirectorItem,
  DirectorItemId,
  ThreadId,
  VoiceDirectorReply,
  type VoiceDirectorScreenAction,
  VoiceDirectorTurn,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as AgentApprovals from "../agents/AgentApprovals.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { BOARD_HOLD_WORDS, HOLD_WORDS, iso } from "../director/DirectorDecide.ts";
import * as Crypto from "effect/Crypto";
import { hardStopFor, hardStopQuestion } from "../director/DirectorPolicy.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  checkSpokenApprovalSafety,
  describePendingApprovals,
  formatSpokenApprovalReadBack,
  matchPendingApproval,
  parseSpokenApprovalIntent,
  type SpokenApprovalRequestSummary,
} from "./SpokenApprovals.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import {
  actionsForItem,
  buildCallStartGreeting,
  buildDirectorAgenda,
  parseScreenOpenIntent,
} from "./voiceDirectorStage.ts";
import {
  CONFIRM_TTL_MS,
  NEVER_WORDS,
  clean,
  confirm,
  doneSpeech,
  findAgents,
  findItems,
  isNo,
  isRequest,
  isYes,
  neverByVoice,
  parseChangeIntent,
  readBack,
  resolveChange,
  toCommand,
  type ChangeCall,
  type PendingChange,
  type VoiceAgent,
} from "./voiceDirectorChanges.ts";

/**
 * The Director's voice tools. Fast-path deterministic reads (`board_status`, `whats_blocked`,
 * `item_detail`, `recent_events`, `agent_workload`) answer straight from the live board with zero
 * model latency. Natural follow-ups and open-ended questions fall back to `VoiceDirectorLlm`, a
 * fast board-grounded responder that can answer conversationally or propose a validated change.
 * Every change — deterministic or LLM-proposed — passes through safety gates and a spoken
 * read-back requiring a fresh yes within a minute before mutating the board.
 */

export type VoiceDirectorToolCall =
  | { readonly tool: "board_status" }
  | { readonly tool: "whats_blocked" }
  | { readonly tool: "item_detail"; readonly query: string }
  | { readonly tool: "recent_events" }
  | { readonly tool: "agent_workload"; readonly query: string };

type AgentNames = ReadonlyMap<string, string>;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const list = (items: ReadonlyArray<string>, limit = 3) => {
  const shown = items.slice(0, limit);
  const rest = items.length - shown.length;
  const joined =
    shown.length <= 1
      ? (shown[0] ?? "")
      : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
  return rest > 0 ? `${joined}, and ${rest} more` : joined;
};
const minutes = (n: number) => (n < 1 ? "under a minute" : plural(Math.round(n), "minute"));
const usd = (n: number) => `$${n.toFixed(2)}`;
const ageMinutes = (iso: string | null, now: number) =>
  iso ? Math.max(0, (now - Date.parse(iso)) / 60_000) : null;
const STATE: Record<DirectorItem["state"], string> = {
  queued: "queued",
  running: "running",
  verifying: "being checked",
  needs_owner: "waiting for you",
  done: "done",
  failed: "failed",
  cancelled: "cancelled",
};

const GENERIC_AGENT_QUERY = /^(everyone|everybody|anyone|anybody|all|things|going on|happening)$/;

/** Maps an utterance to a fast-path read tool, or null when it should route elsewhere. */
export const parseReadIntent = (utterance: string): VoiceDirectorToolCall | null => {
  const text = clean(utterance);
  if (!text) return null;
  if (
    /\b(what's|what is|anything|something|any work|who's|who is) (blocked|stuck|waiting|holding|held)\b/.test(
      text,
    ) ||
    /\b(whats blocked|what's blocked|what needs me|what do you need|needs my|waiting on me|waiting for me|anything need me|anything needs me|any blockers)\b/.test(
      text,
    )
  )
    return { tool: "whats_blocked" };
  if (
    /\b(recent events?|what just happened|what happened recently|latest activity|recent activity|what changed)\b/.test(
      text,
    )
  )
    return { tool: "recent_events" };
  const agentWorkload =
    /^(?:(?:and |so |ok |okay |hey )?(?:director )?)?(?:what's|what is|whats) (?:the )?(.+?) (?:working on|doing|up to)(?: right now| now| today)?$/.exec(
      text,
    );
  if (agentWorkload) {
    const query = agentWorkload[1]!.trim();
    if (query && !GENERIC_AGENT_QUERY.test(query)) return { tool: "agent_workload", query };
  }
  const detail =
    /^(?:(?:and |so |ok |okay |hey )?(?:director )?)?(?:how's|how is|what's the status of|status of|status on|update on|check on|tell me about|where are we on|where are we with|what happened (?:to|with)) (?:the )?(.+?)(?: going| doing)?$/.exec(
      text,
    );
  if (detail) {
    const query = detail[1]!.trim();
    if (
      query &&
      !/^(it|everything|things|the board|board|the director|director|work|today|all)$/.test(query)
    )
      return { tool: "item_detail", query };
  }
  if (
    /\b(board status|status|how are things|how's it going|how is it going|how's everything|how is everything|what's running|what is running|what's going on|what is going on|what's on the board|what is on the board|catch me up|brief me|briefing|summary|recap|overview)\b/.test(
      text,
    )
  )
    return { tool: "board_status" };
  return null;
};

/** Spoken summary of the board: what runs, what queues, what needs Owner, and spend. */
export const boardStatus = (board: DirectorBoard, agentNames: AgentNames, now: number): string => {
  const parts: string[] = [];
  const mode =
    board.mode === "shadow"
      ? "The Director is in shadow mode, so it only records what it would do"
      : board.mode === "off"
        ? "The Director is off"
        : "The Director is running";
  parts.push(board.paused ? `${mode}, and paused.` : `${mode}.`);
  if (board.hold) parts.push(`New work is held because ${BOARD_HOLD_WORDS[board.hold]}.`);
  const active = board.items.filter(
    (item) => item.state === "running" || item.state === "verifying",
  );
  const queued = board.items.filter((item) => item.state === "queued");
  const needs = board.items.filter((item) => item.state === "needs_owner");
  const failed = board.items.filter((item) => item.state === "failed");
  if (active.length > 0) {
    const shown = active.slice(0, 3).map((item) => {
      const who = item.laneAgentId ? agentNames.get(item.laneAgentId) : undefined;
      const age = ageMinutes(item.startedAt, now);
      return `${item.title}${who ? ` with ${who}` : ""}${age === null ? "" : ` for ${minutes(age)}`}`;
    });
    const more = active.length > shown.length ? `, and ${active.length - shown.length} more` : "";
    parts.push(`${plural(active.length, "item")} running: ${shown.join("; ")}${more}.`);
  } else parts.push("Nothing is running right now.");
  if (queued.length > 0) parts.push(`${plural(queued.length, "item")} queued.`);
  if (needs.length > 0)
    parts.push(
      `${plural(needs.length, "item")} ${needs.length === 1 ? "needs" : "need"} you: ${list(needs.map((item) => item.title))}.`,
    );
  if (failed.length > 0) parts.push(`${plural(failed.length, "item")} failed.`);
  const cap = board.limits.dailyBudgetUsd;
  if (board.spentTodayUsd > 0 || cap !== null)
    parts.push(
      cap === null
        ? `Spent ${usd(board.spentTodayUsd)} today.`
        : `Spent ${usd(board.spentTodayUsd)} of ${usd(cap)} today.`,
    );
  return parts.join(" ");
};

/** What needs Owner or is held up, skipping work that is only waiting for a normal slot. */
export const whatsBlocked = (board: DirectorBoard): string => {
  const parts: string[] = [];
  if (board.paused) parts.push("The Director is paused.");
  if (board.hold) parts.push(`No new work starts: ${BOARD_HOLD_WORDS[board.hold]}.`);
  const needs = board.items.filter((item) => item.state === "needs_owner");
  for (const item of needs.slice(0, 3))
    parts.push(`${item.title} needs you${item.question ? `: ${item.question}` : "."}`);
  if (needs.length > 3) parts.push(`Plus ${needs.length - 3} more waiting for you.`);
  const held = board.items.filter(
    (item) => item.state === "queued" && item.holdReason && item.holdReason !== "waiting_for_slot",
  );
  for (const item of held.slice(0, 2))
    parts.push(`${item.title} is waiting: ${HOLD_WORDS[item.holdReason!]}.`);
  const failed = board.items.filter((item) => item.state === "failed");
  if (failed.length > 0)
    parts.push(
      `Failed: ${list(
        failed.map((item) => item.title),
        2,
      )}.`,
    );
  return parts.length > 0 ? parts.join(" ") : "Nothing is blocked, and nothing needs you.";
};

/** Spoken detail on one item found by spoken words. */
export const itemDetail = (
  board: DirectorBoard,
  query: string,
  agentNames: AgentNames,
  now: number,
): string => {
  const matches = findItems(board, query);
  if (matches.length === 0) return `I couldn't find work called ${query} on the board.`;
  if (matches.length > 1)
    return `I found ${matches.length} matches: ${list(
      matches.map((item) => item.title),
      4,
    )}. Which one?`;
  const item = matches[0]!;
  const who = item.laneAgentId ? agentNames.get(item.laneAgentId) : undefined;
  const parts = [`${item.title} is ${STATE[item.state]}${who ? `, with ${who}` : ""}.`];
  if (item.state === "running" || item.state === "verifying") {
    const age = ageMinutes(item.startedAt, now);
    if (age !== null)
      parts.push(
        `It started ${minutes(age)} ago; it should take about ${minutes(item.expectedMinutes)}.`,
      );
  } else if (item.state === "needs_owner" && item.question)
    parts.push(`The question: ${item.question}`);
  else if (item.state === "queued" && item.holdReason)
    parts.push(`It is ${HOLD_WORDS[item.holdReason]}.`);
  else if (item.state === "failed" && item.lastError)
    parts.push(`Last error: ${item.lastError.slice(0, 140)}.`);
  return parts.join(" ");
};

const recentEventsSummary = (board: DirectorBoard): string => {
  const events = board.recentEvents.slice(-4).toReversed();
  if (events.length === 0) return "Nothing recent has been recorded on the board yet.";
  const lines = events.map((ev) => ev.summary.replace(/[.]+$/, ""));
  return `Most recent activity: ${lines.join(". ")}.`;
};

const agentWorkloadSummary = (
  board: DirectorBoard,
  query: string,
  agents: ReadonlyArray<VoiceAgent>,
): { readonly speech: string; readonly agentId: string | null } => {
  const matched = findAgents(agents, query);
  if (matched.length === 0) return { speech: "", agentId: null };
  if (matched.length > 1) {
    return {
      speech: `Which agent do you mean: ${list(
        matched.map((agent) => agent.name),
        4,
      )}?`,
      agentId: null,
    };
  }
  const agent = matched[0]!;
  const paused = board.lanes.find((lane) => lane.agentId === agent.id)?.paused ?? false;
  const owned = board.items.filter((item) => item.laneAgentId === agent.id);
  const running = owned.filter((item) => item.state === "running" || item.state === "verifying");
  const queued = owned.filter((item) => item.state === "queued");
  const needs = owned.filter((item) => item.state === "needs_owner");
  const parts: string[] = [];
  if (running.length > 0) {
    parts.push(
      `${agent.name} is working on ${list(
        running.map((item) => item.title),
        3,
      )}.`,
    );
  } else {
    parts.push(`${agent.name} is not running anything right now.`);
  }
  if (paused) parts.push("That lane is paused.");
  if (queued.length > 0) parts.push(`${plural(queued.length, "item")} queued.`);
  if (needs.length > 0) parts.push(`${plural(needs.length, "item")} waiting for you.`);
  return { speech: parts.join(" "), agentId: agent.id };
};

const runReadTool = (
  call: VoiceDirectorToolCall,
  board: DirectorBoard,
  names: AgentNames,
  now: number,
  agents: ReadonlyArray<VoiceAgent> = [],
): string => {
  switch (call.tool) {
    case "board_status":
      return boardStatus(board, names, now);
    case "whats_blocked":
      return whatsBlocked(board);
    case "item_detail":
      return itemDetail(board, call.query, names, now);
    case "recent_events":
      return recentEventsSummary(board);
    case "agent_workload": {
      const summary = agentWorkloadSummary(board, call.query, agents);
      return summary.speech || `I couldn't find an agent named ${call.query}.`;
    }
  }
};

export class VoiceDirectorTools extends Context.Service<
  VoiceDirectorTools,
  {
    /** One step of a Director call: its start, a finished utterance, or its end. */
    readonly turn: (
      input: VoiceDirectorTurn,
    ) => Effect.Effect<VoiceDirectorReply, VoiceConversationError>;
  }
>()("t3/voice/VoiceDirectorTools") {}

interface CallState {
  readonly startedAt: number;
  /** Finished utterances heard so far; only the owner's own speech moves it. */
  heard: number;
  pending: PendingChange | null;
  questions: number;
  readonly done: string[];
  readonly onScreen: string[];
  lastSeenAt: number;
  lastReferencedItemId: DirectorItemId | null;
  lastReferencedApprovalId: string | null;
  lastReferencedAgentId: string | null;
  readonly history: Array<VoiceDirectorLlm.VoiceDirectorTurnHistoryEntry>;
}

/** Calls nobody ended (a closed tab) are dropped after this; nothing waits on them. */
const CALL_IDLE_MS = 3 * 60 * 60_000;
const MAX_CALLS = 20;
const MAX_HISTORY_ENTRIES = 12;

const collectPendingApprovals = (
  board: DirectorBoard,
  agentNames: AgentNames,
  agentApprovals: ReadonlyArray<AgentApproval>,
): ReadonlyArray<SpokenApprovalRequestSummary> => {
  const boardApprovals: ReadonlyArray<SpokenApprovalRequestSummary> = board.items
    .filter((item) => item.state === "needs_owner")
    .map((item) => ({
      requestId: item.id,
      threadId: (item.threadId ?? item.id) as unknown as ThreadId,
      threadTitle: item.title,
      requestKind: "command" as const,
      prompt: item.question ?? item.title,
      source: "board_item" as const,
      agentName: item.laneAgentId ? (agentNames.get(item.laneAgentId) ?? item.laneAgentId) : null,
    }));

  const runtimeApprovals: ReadonlyArray<SpokenApprovalRequestSummary> = agentApprovals.map(
    (approval) => {
      switch (approval._tag) {
        case "secret_use":
          return {
            requestId: approval.id,
            threadId: approval.threadId,
            threadTitle: approval.threadTitle ?? approval.agentLabel,
            requestKind: "permission" as const,
            prompt: `Use secret ${approval.secretName}${approval.purpose ? ` (${approval.purpose})` : ""}`,
            source: "secret_use" as const,
            agentName: approval.agentLabel,
          };
        case "spend":
          return {
            requestId: approval.id,
            threadId: approval.threadId,
            threadTitle: approval.threadTitle ?? approval.agentLabel,
            requestKind: "permission" as const,
            prompt: `Spend ${approval.amount} ${approval.currency} to ${approval.payee} for ${approval.purpose}`,
            source: "spend" as const,
            agentName: approval.agentLabel,
          };
        case "sign_in":
          return {
            requestId: approval.id,
            threadId: approval.threadId,
            threadTitle: approval.threadTitle ?? approval.agentLabel,
            requestKind: "permission" as const,
            prompt: `Sign in to ${approval.host} (${approval.wall})`,
            source: "sign_in" as const,
            agentName: approval.agentLabel,
          };
      }
    },
  );

  return [...boardApprovals, ...runtimeApprovals];
};

const CLARIFY_PENDING_PATTERN =
  /^(?:wait,?\s*)?(?:repeat that|say that again|what did you say|pardon|what does that do|what would that do|what happens if i say yes|which one|which item|which agent|who is that for|why|tell me more|what's the question|what is the question|explain that|wait why)\b/i;

const describePendingClarification = (
  pending: PendingChange,
  board: DirectorBoard,
  agentNames: AgentNames,
): string => {
  const call = pending.call;
  switch (call.tool) {
    case "answer_escalation": {
      const item = board.items.find((entry) => entry.id === call.itemId);
      const who = item?.laneAgentId ? agentNames.get(item.laneAgentId) : undefined;
      const question = item?.question ? ` It asks: ${item.question}` : "";
      const action =
        call.decision === "approve"
          ? "approve"
          : call.decision === "cancel"
            ? "decline"
            : "run again";
      return `I'm ready to ${action} "${call.title}"${who ? ` for ${who}` : ""}.${question} Say yes to confirm, or no to cancel.`;
    }
    case "cancel_item": {
      const item = board.items.find((entry) => entry.id === call.itemId);
      const who = item?.laneAgentId ? agentNames.get(item.laneAgentId) : undefined;
      return `I'm ready to cancel "${call.title}"${who ? ` with ${who}` : ""}${call.running ? ", which will stop the work running on it" : ""}. Say yes to confirm, or no to cancel.`;
    }
    case "pause_all":
      return "I'm ready to pause the Director so no new work starts while running work finishes. Say yes to confirm, or no to cancel.";
    case "resume_all":
      return "I'm ready to resume the Director so queued work can start again. Say yes to confirm, or no to cancel.";
    case "pause_agent":
      return `I'm ready to pause ${call.agentName}, so no new work starts in that lane. Say yes to confirm, or no to cancel.`;
    case "resume_agent":
      return `I'm ready to resume ${call.agentName} so queued work can start. Say yes to confirm, or no to cancel.`;
    default:
      return `${pending.readBack.replace(/Say yes to confirm\.$/, "")}Say yes to confirm, or no to cancel.`;
  }
};

const make = Effect.gen(function* () {
  const store = yield* DirectorStore.DirectorStore;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const settings = yield* ServerSettingsService;
  const crypto = yield* Crypto.Crypto;
  const approvalsOpt = yield* Effect.serviceOption(AgentApprovals.AgentApprovals);
  const llmOpt = yield* Effect.serviceOption(VoiceDirectorLlm.VoiceDirectorLlm);
  const calls = new Map<string, CallState>();
  // One step at a time, so a yes can never race the read-back it answers.
  const lock = yield* Semaphore.make(1);
  const storage = () => new VoiceConversationError({ reason: "storage" });

  const enabled = settings.getSettings.pipe(
    Effect.mapError(storage),
    Effect.flatMap((value) =>
      value.director2.voiceDirectorCall
        ? Effect.void
        : Effect.fail(new VoiceConversationError({ reason: "disabled" })),
    ),
  );
  const roster = agents.list.pipe(
    Effect.map((entries): ReadonlyArray<VoiceAgent> =>
      entries
        .filter((agent) => !agent.archivedAt)
        .map((agent) => ({ id: agent.profile.id, name: agent.profile.name })),
    ),
    // A missing roster only costs names in speech and agent matching.
    Effect.orElseSucceed((): ReadonlyArray<VoiceAgent> => []),
  );
  const listApprovals = Effect.gen(function* () {
    if (Option.isNone(approvalsOpt)) return [] as ReadonlyArray<AgentApproval>;
    return yield* approvalsOpt.value.list.pipe(
      Effect.map((result) => result.approvals),
      Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<AgentApproval>)),
    );
  });

  const reply = (patch: Partial<VoiceDirectorReply>): VoiceDirectorReply => ({
    handled: false,
    speech: "",
    tool: null,
    screen: null,
    pending: false,
    directorThreadId: null,
    directorName: "Director",
    ...patch,
  });

  const recordTurn = (call: CallState, userText: string, speech: string) => {
    const trimmedUser = userText.trim();
    const trimmedSpeech = speech.trim();
    if (trimmedUser) call.history.push({ role: "user", text: trimmedUser });
    if (trimmedSpeech) call.history.push({ role: "assistant", text: trimmedSpeech });
    while (call.history.length > MAX_HISTORY_ENTRIES) call.history.shift();
  };

  const event = (draft: DirectorStore.DirectorEventDraft) =>
    store.appendEvent(draft).pipe(Effect.mapError(storage));

  /** Refuses by voice, writes the request to the timeline, and raises it on screen. */
  const toScreen = (
    call: CallState,
    utteranceText: string,
    speech: string,
    why: string,
    detail = utteranceText,
    actions?: ReadonlyArray<VoiceDirectorScreenAction>,
  ) =>
    Effect.gen(function* () {
      call.onScreen.push(utteranceText.slice(0, 300));
      yield* event({
        kind: "voice.needs_screen",
        actor: "voice",
        summary: `Asked by voice, to finish on screen: "${utteranceText.slice(0, 300)}"`,
        detail: { utterance: utteranceText.slice(0, 2000), why },
      });
      return reply({
        handled: true,
        tool: "needs_screen",
        speech,
        screen: { title: "Finish this on screen", detail: detail.slice(0, 2000) },
        ...(actions && actions.length > 0 ? { actions: [...actions] } : {}),
      });
    });

  /** Same hard-stop policy the Director uses everywhere: never crossed by voice. */
  const screenForChange = (change: ChangeCall, board: DirectorBoard) => {
    const item =
      "itemId" in change ? board.items.find((entry) => entry.id === change.itemId) : null;
    const stop = hardStopFor(toCommand(change), item);
    const label = "title" in change ? change.title : (item?.title ?? "This request");
    return stop ? hardStopQuestion(label, stop) : null;
  };

  const trackChangeReference = (call: CallState, changeCall: ChangeCall) => {
    if ("itemId" in changeCall) {
      call.lastReferencedItemId = changeCall.itemId;
      call.lastReferencedApprovalId = changeCall.itemId;
    }
    if ("agentId" in changeCall) {
      call.lastReferencedAgentId = changeCall.agentId;
    } else if (changeCall.tool === "dispatch_item" && changeCall.laneAgentId) {
      call.lastReferencedAgentId = changeCall.laneAgentId;
    }
  };

  const proposeChangeCall = (
    call: CallState,
    changeCall: ChangeCall,
    utteranceText: string,
    board: DirectorBoard,
    agentsList: ReadonlyArray<VoiceAgent>,
    now: number,
  ) =>
    Effect.gen(function* () {
      const question = screenForChange(changeCall, board);
      if (question) {
        return yield* toScreen(
          call,
          utteranceText,
          "That needs a decision on screen. I've put it there for you.",
          "hard_stop",
          question,
        );
      }
      trackChangeReference(call, changeCall);
      const token = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
      const speech = readBack(changeCall, agentsList);
      call.pending = {
        token,
        call: changeCall,
        readBack: speech,
        heardAtReadBack: call.heard,
        expiresAt: now + CONFIRM_TTL_MS,
      };
      return reply({ handled: true, tool: changeCall.tool, speech, pending: true });
    });

  const utterance = (call: CallState, text: string, now: number) =>
    Effect.gen(function* () {
      call.heard++;
      const board = yield* store.board.pipe(Effect.mapError(storage));
      const agentsList = yield* roster;
      const agentApprovals = yield* listApprovals;
      const names = new Map(agentsList.map((agent) => [agent.id, agent.name]));
      const allPendingApprovals = collectPendingApprovals(board, names, agentApprovals);
      const agenda = buildDirectorAgenda(board, names, agentApprovals, now);
      const directorAgent =
        board.directorAgentId === null
          ? null
          : yield* agents.read(board.directorAgentId).pipe(Effect.option);
      const directorThreadId =
        directorAgent?._tag === "Some" ? (directorAgent.value.primaryThreadId ?? null) : null;

      const finish = (res: VoiceDirectorReply): VoiceDirectorReply => {
        if (res.speech) recordTurn(call, text, res.speech);
        return {
          ...res,
          agenda: res.agenda ?? [...agenda],
        };
      };
      const clarify = () =>
        finish(
          reply({
            handled: true,
            tool: "clarify",
            speech:
              "I can walk through what's open, open a sign-in or visual preview on your screen, check any item, or pause, retry, cancel, approve, or add work — or open the Director thread for deeper work.",
          }),
        );

      const handleProposedFromLlm = (
        change: VoiceDirectorLlm.VoiceDirectorProposedChange,
      ): Effect.Effect<VoiceDirectorReply, VoiceConversationError> =>
        Effect.gen(function* () {
          switch (change.action) {
            case "pause_board":
              if (board.paused)
                return reply({ handled: true, speech: "The Director is already paused." });
              return yield* proposeChangeCall(
                call,
                { tool: "pause_all" },
                text,
                board,
                agentsList,
                now,
              );
            case "resume_board":
              if (!board.paused)
                return reply({ handled: true, speech: "The Director is not paused." });
              return yield* proposeChangeCall(
                call,
                { tool: "resume_all" },
                text,
                board,
                agentsList,
                now,
              );
            case "pause_agent":
            case "resume_agent": {
              const agent = agentsList.find((entry) => entry.id === change.agentId);
              if (!agent)
                return reply({ handled: true, speech: "I couldn't find that agent on the team." });
              const lanePaused =
                board.lanes.find((lane) => lane.agentId === agent.id)?.paused ?? false;
              if (change.action === "pause_agent" && lanePaused)
                return reply({ handled: true, speech: `${agent.name} is already paused.` });
              if (change.action === "resume_agent" && !lanePaused)
                return reply({ handled: true, speech: `${agent.name} is not paused.` });
              return yield* proposeChangeCall(
                call,
                { tool: change.action, agentId: agent.id, agentName: agent.name },
                text,
                board,
                agentsList,
                now,
              );
            }
            case "approve_item":
            case "decline_item": {
              const matchedApproval = allPendingApprovals.find(
                (req) => req.requestId === change.itemId,
              );
              if (matchedApproval && matchedApproval.source !== "board_item") {
                const safety = checkSpokenApprovalSafety(matchedApproval);
                return yield* toScreen(
                  call,
                  text,
                  `${safety.reason ?? "This approval must be handled on screen."} I've put it on screen for you.`,
                  "spoken_approval_hard_stop",
                  `${matchedApproval.threadTitle}: ${matchedApproval.prompt}`,
                );
              }
              const item = board.items.find((entry) => entry.id === change.itemId);
              if (!item)
                return reply({ handled: true, speech: "I couldn't find that item on the board." });
              if (item.state !== "needs_owner")
                return reply({
                  handled: true,
                  speech: `${item.title} is not waiting for an answer.`,
                });
              if (change.action === "approve_item") {
                if (matchedApproval) {
                  const safety = checkSpokenApprovalSafety(matchedApproval);
                  if (!safety.allowedByVoice) {
                    return yield* toScreen(
                      call,
                      text,
                      `${safety.reason} I've put it on screen for you.`,
                      "spoken_approval_hard_stop",
                      `${matchedApproval.threadTitle}: ${matchedApproval.prompt}`,
                    );
                  }
                }
                if (
                  item.questionKind === "allow" ||
                  neverByVoice(`${item.title} ${item.question ?? ""}`)
                ) {
                  return yield* toScreen(
                    call,
                    text,
                    `${item.title} needs a decision I can't take by voice. I've put it on your screen.`,
                    "hard_stop",
                  );
                }
                if (item.questionKind === "run_again") {
                  return reply({
                    handled: true,
                    speech: `${item.title} asks whether to run it again. Say "retry ${item.title}" to run it again.`,
                  });
                }
              }
              const decision = change.action === "approve_item" ? "approve" : "cancel";
              return yield* proposeChangeCall(
                call,
                {
                  tool: "answer_escalation",
                  itemId: item.id,
                  title: item.title,
                  decision,
                  ...(matchedApproval
                    ? {
                        readBackOverride: formatSpokenApprovalReadBack(
                          matchedApproval,
                          decision === "approve" ? "accept" : "decline",
                        ),
                      }
                    : {}),
                },
                text,
                board,
                agentsList,
                now,
              );
            }
            case "retry_item": {
              const item = board.items.find((entry) => entry.id === change.itemId);
              if (!item)
                return reply({ handled: true, speech: "I couldn't find that item on the board." });
              if (item.state === "needs_owner") {
                if (item.questionKind === "allow") {
                  return yield* toScreen(
                    call,
                    text,
                    `${item.title} needs a decision I can't take by voice. I've put it on your screen.`,
                    "hard_stop",
                  );
                }
                return yield* proposeChangeCall(
                  call,
                  {
                    tool: "answer_escalation",
                    itemId: item.id,
                    title: item.title,
                    decision: "retry",
                  },
                  text,
                  board,
                  agentsList,
                  now,
                );
              }
              if (item.state !== "failed" && item.state !== "cancelled") {
                return reply({
                  handled: true,
                  speech: `${item.title} is ${STATE[item.state]}, so there is nothing to retry.`,
                });
              }
              return yield* proposeChangeCall(
                call,
                { tool: "retry_item", itemId: item.id, title: item.title },
                text,
                board,
                agentsList,
                now,
              );
            }
            case "cancel_item": {
              const item = board.items.find((entry) => entry.id === change.itemId);
              if (!item)
                return reply({ handled: true, speech: "I couldn't find that item on the board." });
              if (
                item.state !== "queued" &&
                item.state !== "running" &&
                item.state !== "verifying" &&
                item.state !== "needs_owner"
              ) {
                return reply({ handled: true, speech: `${item.title} is already ${item.state}.` });
              }
              return yield* proposeChangeCall(
                call,
                {
                  tool: "cancel_item",
                  itemId: item.id,
                  title: item.title,
                  running: item.state === "running" || item.state === "verifying",
                },
                text,
                board,
                agentsList,
                now,
              );
            }
            case "add_outcome": {
              const outcomeTitle = change.title.trim().slice(0, 200);
              if (!outcomeTitle) return clarify();
              return yield* proposeChangeCall(
                call,
                {
                  tool: "add_outcome",
                  title: outcomeTitle,
                  detail: (change.detail?.trim() || text.trim()).slice(0, 4000),
                },
                text,
                board,
                agentsList,
                now,
              );
            }
            case "dispatch_item": {
              const itemTitle = change.title.trim().slice(0, 200);
              if (!itemTitle) return clarify();
              const laneAgentId =
                change.agentId && agentsList.some((entry) => entry.id === change.agentId)
                  ? change.agentId
                  : null;
              return yield* proposeChangeCall(
                call,
                {
                  tool: "dispatch_item",
                  title: itemTitle,
                  spec: (change.spec?.trim() || `Asked for by voice: "${text.trim()}"`).slice(
                    0,
                    4000,
                  ),
                  laneAgentId,
                },
                text,
                board,
                agentsList,
                now,
              );
            }
          }
        });

      const applyLlmReferences = (decision: VoiceDirectorLlm.VoiceDirectorLlmDecision) => {
        if (
          decision.referencedItemId &&
          board.items.some((entry) => entry.id === decision.referencedItemId)
        ) {
          call.lastReferencedItemId = decision.referencedItemId as DirectorItemId;
        }
        if (
          decision.referencedAgentId &&
          agentsList.some((entry) => entry.id === decision.referencedAgentId)
        ) {
          call.lastReferencedAgentId = decision.referencedAgentId;
        }
      };

      const askLlm = (pendingReadBack: string | null) =>
        Option.isSome(llmOpt)
          ? llmOpt.value.respond({
              utterance: text,
              board,
              agents: agentsList,
              approvals: agentApprovals,
              history: call.history,
              lastReferencedItemId: call.lastReferencedItemId,
              lastReferencedAgentId: call.lastReferencedAgentId,
              pendingReadBack,
              now,
            })
          : Effect.succeed(null);

      // 1. Confirmation loop when a change is waiting for a yes/no.
      if (call.pending !== null) {
        const pending = call.pending;
        if (isYes(text)) {
          call.pending = null;
          const outcome = confirm(pending, pending.token, call.heard, now);
          if (outcome === "expired")
            return finish(
              reply({
                handled: true,
                speech: "That has timed out. Say the request again if you still want it.",
              }),
            );
          if (outcome !== "confirmed")
            return finish(reply({ handled: true, speech: pending.readBack }));
          const question = screenForChange(pending.call, board);
          if (question)
            return finish(
              yield* toScreen(
                call,
                text,
                "That needs a decision on screen. I've put it there for you.",
                "hard_stop",
                question,
              ),
            );
          yield* store.command(toCommand(pending.call), "voice").pipe(Effect.mapError(storage));
          const speech = doneSpeech(pending.call);
          call.done.push(speech);
          return finish(reply({ handled: true, tool: pending.call.tool, speech }));
        }
        if (isNo(text)) {
          call.pending = null;
          return finish(reply({ handled: true, speech: "Okay, I won't do that." }));
        }
        if (now > pending.expiresAt) {
          call.pending = null;
        } else if (CLARIFY_PENDING_PATTERN.test(text.trim())) {
          call.pending = { ...pending, expiresAt: now + CONFIRM_TTL_MS };
          return finish(
            reply({
              handled: true,
              tool: "confirm_clarify",
              speech: describePendingClarification(pending, board, names),
              pending: true,
            }),
          );
        } else {
          // Explicit new deterministic command/query drops the stale pending confirmation
          // (so e.g. "pause everything" -> "what's blocked?" -> "yes" never executes the old pause).
          const isExplicitNewIntent =
            parseSpokenApprovalIntent(text) !== null ||
            parseReadIntent(text) !== null ||
            parseChangeIntent(text) !== null;
          if (isExplicitNewIntent) {
            call.pending = null;
          } else {
            const llmDecision = yield* askLlm(pending.readBack);
            if (llmDecision) {
              applyLlmReferences(llmDecision);
              if (llmDecision.kind === "answer") {
                call.pending = { ...pending, expiresAt: now + CONFIRM_TTL_MS };
                call.questions++;
                return finish(
                  reply({
                    handled: true,
                    tool: "conversational_answer",
                    speech: `${llmDecision.speech} Still waiting: say yes to confirm, or no to cancel.`,
                    pending: true,
                  }),
                );
              }
              if (llmDecision.kind === "open_screen") {
                call.pending = { ...pending, expiresAt: now + CONFIRM_TTL_MS };
                return finish(
                  reply({
                    handled: true,
                    tool: "open_screen_action",
                    speech: llmDecision.speech,
                    actions: [llmDecision.screenAction],
                    pending: true,
                  }),
                );
              }
              call.pending = null;
              return finish(yield* handleProposedFromLlm(llmDecision.change));
            }
            call.pending = { ...pending, expiresAt: now + CONFIRM_TTL_MS };
            return finish(
              reply({
                handled: true,
                tool: "confirm_clarify",
                speech: `I'm still waiting to confirm. ${pending.readBack}`,
                pending: true,
              }),
            );
          }
        }
      }

      if (isNo(text))
        return finish(
          reply({
            handled: true,
            speech:
              "Nothing was waiting for a yes. Running work keeps going; to stop something, say cancel and its name.",
          }),
        );
      if (isYes(text) && !parseSpokenApprovalIntent(text))
        return finish(reply({ handled: true, speech: "Nothing is waiting for a yes right now." }));

      // 2. Spoken approvals (targeted matching + per-item safety + AgentApprovals visibility).
      const approvalIntent = parseSpokenApprovalIntent(text);
      if (approvalIntent !== null) {
        if (approvalIntent.action === "list") {
          call.questions++;
          if (allPendingApprovals.length === 1) {
            const only = allPendingApprovals[0]!;
            call.lastReferencedApprovalId = only.requestId;
            if (only.source === "board_item") {
              call.lastReferencedItemId = only.requestId as DirectorItemId;
            }
          }
          return finish(
            reply({
              handled: true,
              tool: "spoken_approvals_list",
              speech: describePendingApprovals(allPendingApprovals),
            }),
          );
        }

        if (allPendingApprovals.length === 0) {
          if (approvalIntent.query === null) {
            return finish(
              reply({
                handled: true,
                tool: "spoken_approvals_list",
                speech: "There are no pending approvals right now.",
              }),
            );
          }
          // Fall through to resolveChange when a named item might exist in another state.
        } else {
          const matched = matchPendingApproval(
            allPendingApprovals,
            approvalIntent.query,
            call.lastReferencedApprovalId ?? call.lastReferencedItemId,
          );
          if (matched !== null) {
            call.lastReferencedApprovalId = matched.requestId;
            if (matched.source === "board_item") {
              call.lastReferencedItemId = matched.requestId as DirectorItemId;
            }
            const safety = checkSpokenApprovalSafety(matched);
            if (
              matched.source !== "board_item" ||
              (approvalIntent.action === "approve" && !safety.allowedByVoice)
            ) {
              return finish(
                yield* toScreen(
                  call,
                  text,
                  `${safety.reason ?? "This approval must be reviewed on screen."} I've put it on screen for you.`,
                  "spoken_approval_hard_stop",
                  `${matched.threadTitle}: ${matched.prompt}`,
                ),
              );
            }
            const boardItem = board.items.find((entry) => entry.id === matched.requestId);
            if (boardItem) {
              if (approvalIntent.action === "approve") {
                if (
                  boardItem.questionKind === "allow" ||
                  neverByVoice(`${boardItem.title} ${boardItem.question ?? ""}`)
                ) {
                  return finish(
                    yield* toScreen(
                      call,
                      text,
                      `${boardItem.title} needs a decision I can't take by voice. I've put it on your screen.`,
                      "hard_stop",
                    ),
                  );
                }
                if (boardItem.questionKind === "run_again") {
                  return finish(
                    reply({
                      handled: true,
                      speech: `${boardItem.title} asks whether to run it again. Say "retry ${boardItem.title}" to run it again.`,
                    }),
                  );
                }
              }
              const decision = approvalIntent.action === "approve" ? "approve" : "cancel";
              return finish(
                yield* proposeChangeCall(
                  call,
                  {
                    tool: "answer_escalation",
                    itemId: boardItem.id,
                    title: boardItem.title,
                    decision,
                    readBackOverride: formatSpokenApprovalReadBack(
                      matched,
                      decision === "approve" ? "accept" : "decline",
                    ),
                  },
                  text,
                  board,
                  agentsList,
                  now,
                ),
              );
            }
          } else if (approvalIntent.query === null && allPendingApprovals.length > 1) {
            return finish(
              reply({
                handled: true,
                tool: "spoken_approvals_list",
                speech: `I found ${allPendingApprovals.length} pending approvals: ${allPendingApprovals
                  .slice(0, 4)
                  .map((req) => req.threadTitle)
                  .join(", ")}. Which one?`,
              }),
            );
          } else if (approvalIntent.query !== null) {
            const needle = approvalIntent.query.toLowerCase();
            const partial = allPendingApprovals.filter(
              (req) =>
                req.threadTitle.toLowerCase().includes(needle) ||
                req.prompt.toLowerCase().includes(needle) ||
                (req.agentName?.toLowerCase().includes(needle) ?? false),
            );
            if (partial.length > 1) {
              return finish(
                reply({
                  handled: true,
                  tool: "spoken_approvals_list",
                  speech: `I found ${partial.length} matching approvals: ${partial
                    .slice(0, 4)
                    .map((req) => req.threadTitle)
                    .join(", ")}. Which one?`,
                }),
              );
            }
          }
        }
      }

      // 2.5. Fast-path screen-driving actions (open sign-in, visual preview, thread, walkthrough).
      const screenOpen = parseScreenOpenIntent({
        text,
        board,
        approvals: agentApprovals,
        agenda,
        lastReferencedItemId: call.lastReferencedItemId,
        directorThreadId,
      });
      if (screenOpen !== null) {
        if (screenOpen.referencedItemId) {
          call.lastReferencedItemId = screenOpen.referencedItemId;
        }
        call.questions++;
        return finish(
          reply({
            handled: true,
            tool: screenOpen.tool,
            speech: screenOpen.speech,
            actions: [...screenOpen.actions],
            ...(screenOpen.agenda ? { agenda: [...screenOpen.agenda] } : {}),
          }),
        );
      }

      // 3. Fast-path deterministic read tools.
      const read = parseReadIntent(text);
      if (read !== null) {
        if (read.tool === "agent_workload") {
          const summary = agentWorkloadSummary(board, read.query, agentsList);
          if (summary.speech) {
            if (summary.agentId) call.lastReferencedAgentId = summary.agentId;
            call.questions++;
            return finish(reply({ handled: true, tool: read.tool, speech: summary.speech }));
          }
          // Unmatched agent name falls through so the LLM can answer nuanced questions.
        } else {
          if (read.tool === "item_detail") {
            const found = findItems(board, read.query);
            if (found.length === 1) {
              call.lastReferencedItemId = found[0]!.id;
              if (found[0]!.state === "needs_owner") call.lastReferencedApprovalId = found[0]!.id;
            }
          } else if (read.tool === "whats_blocked") {
            const needs = board.items.filter((item) => item.state === "needs_owner");
            if (needs.length === 1) {
              call.lastReferencedItemId = needs[0]!.id;
              call.lastReferencedApprovalId = needs[0]!.id;
            }
          }
          let readActions: ReadonlyArray<VoiceDirectorScreenAction> | undefined;
          if (read.tool === "item_detail") {
            const found = findItems(board, read.query);
            if (found.length === 1) {
              readActions = actionsForItem(found[0]!, agentApprovals);
            }
          } else if (read.tool === "whats_blocked") {
            readActions = agenda.slice(0, 4).map((entry) => entry.action);
          }
          call.questions++;
          return finish(
            reply({
              handled: true,
              tool: read.tool,
              speech: runReadTool(read, board, names, now, agentsList),
              ...(readActions && readActions.length > 0 ? { actions: [...readActions] } : {}),
            }),
          );
        }
      }

      // 4. Hard-stop safety check before deterministic changes or LLM fallback.
      const blocked = neverByVoice(text);
      if (blocked && isRequest(text))
        return finish(
          yield* toScreen(
            call,
            text,
            `${NEVER_WORDS[blocked]} I don't do by voice. I've put it on your screen.`,
            blocked,
          ),
        );

      // 5. Fast-path deterministic change tools.
      const change = parseChangeIntent(text);
      if (change !== null) {
        const resolved = resolveChange(change, text, board, agentsList, {
          lastReferencedItemId: call.lastReferencedItemId,
        });
        if (resolved.kind === "say")
          return finish(reply({ handled: true, speech: resolved.speech }));
        if (resolved.kind === "screen")
          return finish(yield* toScreen(call, text, resolved.speech, resolved.reason));
        if (resolved.kind === "call") {
          return finish(
            yield* proposeChangeCall(call, resolved.call, text, board, agentsList, now),
          );
        }
      }

      // 6. Hybrid Conversational LLM Fallback (grounded in live board + call history).
      const llmDecision = yield* askLlm(null);
      if (llmDecision !== null) {
        applyLlmReferences(llmDecision);
        if (llmDecision.kind === "answer") {
          const refItem = llmDecision.referencedItemId
            ? board.items.find((entry) => entry.id === llmDecision.referencedItemId)
            : null;
          const refActions = refItem ? actionsForItem(refItem, agentApprovals) : undefined;
          call.questions++;
          return finish(
            reply({
              handled: true,
              tool: "conversational_answer",
              speech: llmDecision.speech,
              ...(refActions && refActions.length > 0 ? { actions: [...refActions] } : {}),
            }),
          );
        }
        if (llmDecision.kind === "open_screen") {
          call.questions++;
          return finish(
            reply({
              handled: true,
              tool: "open_screen_action",
              speech: llmDecision.speech,
              actions: [llmDecision.screenAction],
            }),
          );
        }
        return finish(yield* handleProposedFromLlm(llmDecision.change));
      }

      return clarify();
    });

  const end = (callId: string, call: CallState, input: VoiceDirectorTurn, now: number) =>
    Effect.gen(function* () {
      calls.delete(callId);
      const mins = Math.max(1, Math.round((now - call.startedAt) / 60_000));
      const parts = [`Voice call, about ${mins} minute${mins === 1 ? "" : "s"}.`];
      if (call.questions > 0)
        parts.push(`${call.questions} board question${call.questions === 1 ? "" : "s"}.`);
      parts.push(...call.done);
      if (call.onScreen.length > 0)
        parts.push(`Put on screen: ${call.onScreen.map((text) => `"${text}"`).join(", ")}.`);
      if (call.pending !== null) parts.push(`Not confirmed: ${call.pending.readBack}`);
      yield* event({
        kind: "voice.call",
        actor: "voice",
        summary: parts.join(" ").slice(0, 2000),
        detail: {
          callId,
          startedAt: iso(call.startedAt),
          minutes: mins,
          questions: call.questions,
          done: call.done,
          onScreen: call.onScreen,
          transcript: (input.transcript ?? "").slice(-20000),
        },
      });
      return reply({ handled: true });
    });

  const turn = Effect.fn("VoiceDirectorTools.turn")(
    function* (input: VoiceDirectorTurn) {
      yield* enabled;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      for (const [id, call] of calls) if (now - call.lastSeenAt > CALL_IDLE_MS) calls.delete(id);
      if (input.action === "start") {
        if (!calls.has(input.callId)) {
          if (calls.size >= MAX_CALLS)
            return yield* new VoiceConversationError({ reason: "invalid_input" });
          calls.set(input.callId, {
            startedAt: now,
            heard: 0,
            pending: null,
            questions: 0,
            done: [],
            onScreen: [],
            lastSeenAt: now,
            lastReferencedItemId: null,
            lastReferencedApprovalId: null,
            lastReferencedAgentId: null,
            history: [],
          });
        }
        const board = yield* store.board.pipe(Effect.mapError(storage));
        const agentsList = yield* roster;
        const agentApprovals = yield* listApprovals;
        const names = new Map(agentsList.map((entry) => [entry.id, entry.name]));
        const director =
          board.directorAgentId === null
            ? null
            : yield* agents.read(board.directorAgentId).pipe(Effect.option);
        const agent = director?._tag === "Some" ? director.value : null;
        const directorName = agent?.profile.name ?? "Director";
        const agenda = buildDirectorAgenda(board, names, agentApprovals, now);
        const greeting = buildCallStartGreeting(directorName, board, agenda);
        const activeCall = calls.get(input.callId);
        if (activeCall) {
          recordTurn(activeCall, "", greeting);
        }
        return reply({
          handled: true,
          speech: greeting,
          actions: agenda.slice(0, 3).map((entry) => entry.action),
          agenda: [...agenda],
          directorName,
          directorThreadId: (agent?.primaryThreadId ??
            null) as VoiceDirectorReply["directorThreadId"],
        });
      }
      const call = calls.get(input.callId);
      // A step for a call this server never started (or forgot after a restart) changes nothing.
      if (call === undefined)
        return input.action === "end"
          ? reply({ handled: true })
          : reply({
              handled: true,
              speech: "I lost track of this call. Please hang up and call again.",
            });
      call.lastSeenAt = now;
      if (input.action === "end") return yield* end(input.callId, call, input, now);
      return yield* utterance(call, input.text ?? "", now);
    },
    (effect) => lock.withPermits(1)(effect),
  );

  return VoiceDirectorTools.of({ turn });
});

export const layer = Layer.effect(VoiceDirectorTools, make);
