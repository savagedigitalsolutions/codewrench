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
import { asksToStop } from "@t3tools/shared/spokenTurn";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Semaphore from "effect/Semaphore";

import {
  acceptsOffer,
  asOrder,
  classifyDirectorTurn,
  isAddressed,
  endsSentence,
  goesOnFrom,
  isFollowUpQuestion,
  isSaidToDirector,
  joinHalves,
  leansOnReply,
  mayBeForDirector,
  offerIn,
  sayBack,
  saysItWasForDirector,
  soundsAgreed,
  soundsUnfinished,
  splitRefusal,
  type DictationMode,
} from "./voiceDirectorListener.ts";
import { focusOn, resolveCallFocus, type CallFocus } from "./directorFocus.ts";
import * as AgentApprovals from "../agents/AgentApprovals.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import { BOARD_HOLD_WORDS, HOLD_WORDS, iso } from "../director/DirectorDecide.ts";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import {
  hardStopFor,
  hardStopQuestion,
  itemHardStop,
  itemStopCheck,
} from "../director/DirectorPolicy.ts";
import { directorItemThreadId } from "../director/DirectorDispatch.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import {
  draftKey,
  draftQuestion,
  draftSpec,
  draftTitle,
  isDraftItem,
} from "../director/draftItems.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  checkSpokenApprovalSafety,
  describePendingApprovals,
  formatSpokenApprovalReadBack,
  matchPendingApproval,
  parseSpokenApprovalIntent,
  type SpokenApprovalRequestSummary,
} from "./SpokenApprovals.ts";
import { executeVoiceDirectorAutonomousAction } from "./VoiceDirectorAutonomousActions.ts";
import { parseBusinessAsk, type BusinessAsk } from "./voiceBusinessAsk.ts";
import * as VoiceBusinessFacts from "./voiceBusinessFacts.ts";
import * as VoiceCallBack from "./voiceCallBack.ts";
import { boardFacts } from "./directorWording.ts";
import * as VoiceCallQuality from "./voiceCallQuality.ts";
import { addsToCalendar, asksIfTheyHave, nameAskedAbout, ownCalendar } from "./voiceAppPolicy.ts";
import { answerSum } from "./voiceArithmetic.ts";
import * as VoiceDirectorApps from "./VoiceDirectorApps.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorRecall from "./voiceDirectorRecall.ts";
import * as VoiceDrafts from "./voiceDrafts.ts";
import * as VoiceDirectorReminders from "./VoiceDirectorReminders.ts";
import { withoutChanges } from "./voiceSpokenOrders.ts";
import { contentWords, overlap, zoneOf } from "./voiceMemoryText.ts";
import { asksToRemind } from "./voiceReminderText.ts";
import { beginWithinTurn, withinTurn } from "./voiceTurnDeadline.ts";
import * as VoiceLock from "./VoiceLock.ts";
import { asksAboutOwnVoice } from "./voiceClips.ts";
import * as VoiceWorkReports from "./VoiceWorkReports.ts";
import {
  cutShort,
  isEchoOf,
  lastWords,
  mayEcho,
  maySound,
  OWN_VOICE,
  played,
  speaks,
  tooShortToTell,
} from "./voiceOwnEcho.ts";
import { connectedAppNames, readOwnNames } from "./VoiceOwnNames.ts";
import { buildVoiceSttVocabulary, correctVoiceTranscript } from "./voiceTranscriptCorrection.ts";
import {
  actionsForItem,
  UPDATE_OFFER,
  agendaOfCall,
  askedAsMe,
  buildCallStartGreeting,
  buildContextualSuggestions,
  buildDirectorAgenda,
  buildReturnCheckIn,
  buildTriageStep,
  type LastCallAgenda,
  parseScreenOpenIntent,
  parseTriageCommand,
  moreResultsSentence,
  newestFirst,
  withSharedBrowser,
} from "./voiceDirectorStage.ts";
import {
  CONFIRM_TTL_MS,
  CONFIRM_PROMPT,
  NEVER_WORDS,
  clean,
  confirm,
  doneSpeech,
  findAgents,
  findItems,
  asksToBeTold,
  isDirectedConfirmation,
  isExplicitStop,
  isCorrection,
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
import { laterStep, leftover, notDoneYet, stepNotDone } from "./voiceWholeSentence.ts";

/**
 * The Director's voice tools. Fast-path deterministic reads (`board_status`, `whats_blocked`,
 * `item_detail`, `recent_events`, `agent_workload`) answer straight from the live board with zero
 * model latency. Natural follow-ups and open-ended questions fall back to `VoiceDirectorLlm`, a
 * fast board-grounded responder that can answer conversationally or propose a validated change.
 * Read-back proposals require a directed confirmation within a minute.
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

/** What a question about the whole board is made of. "Give me a summary of the contract" is not one. */
const BOARD_WORDS =
  /^(?:our|current|have|while|was|away|out|gone|offline|asleep|overnight|night|look|looking|miss|missed|far|what|what's|whats|who|who's|anything|something|any|from|blocked|blockers?|stuck|waiting|holding|held|needs?|do|did|does|my|on|attention|input|recent|events?|happened|happening|recently|latest|activity|changed|change|since|last|today|today's|tonight|this|morning|afternoon|day|yesterday|board|status|how|how's|things|everything|going|running|catch|brief|briefing|summary|recap|overview|give|tell|show|get|quick|full|in|with|of|all|work|items?|jobs?|agents?|over|it|it's|at|moment|currently|still|else|there's|new|wrong|decisions?)$/;
/** How far back a change was, which on its own could be a question about the calendar. */
const LONGER_AGO = /\b(?:(?:few|couple) (?=hours|days)|hours?\b|days\b|week(?:end)?\b)/g;
/**
 * The board's own reads end here; a second order in the sentence is never dropped. A "status report"
 * is the status, and "anything that needs me" is anything. A report, or "that", is a subject.
 */
const aboutTheBoard = (text: string) =>
  leftover(
    text
      .replace(/\bstatus (?:report|update)s?\b/g, "status")
      .replace(/\bthat(?:'s)? (?=(?:is|are|needs?|blocked|stuck|waiting)\b)/g, ""),
    BOARD_WORDS,
  ).length === 0;

const GENERIC_AGENT_QUERY = /^(everyone|everybody|anyone|anybody|all|things|going on|happening)$/;

/** Maps an utterance to a fast-path read tool, or null when it should route elsewhere. */
export const parseReadIntent = (utterance: string): VoiceDirectorToolCall | null => {
  const text = clean(utterance);
  if (!text || laterStep(utterance)) return null;
  const board = aboutTheBoard(text);
  if (
    board &&
    (/\b(what's|what is|anything|something|any work|who's|who is) (?:(?:that's|that is) )?(blocked|stuck|waiting|holding|held)\b/.test(
      text,
    ) ||
      /\b(whats blocked|what's blocked|what needs me|what do you need|needs my|needs me|waiting on me|waiting for me|anything need me|anything needs me|any blockers)\b/.test(
        text,
      ))
  )
    return { tool: "whats_blocked" };
  if (
    /\b(recent events?|what just happened|what happened recently|latest activity|recent activity|what changed|what's changed|what did i miss|what have i missed)\b/.test(
      text,
    ) &&
    aboutTheBoard(text.replace(LONGER_AGO, ""))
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
    board &&
    /\b(board status|status|how are things|how do things look|how's it going|how is it going|how's everything|how is everything|what's running|what is running|what's going on|what is going on|what's on the board|what is on the board|catch me up|brief me|briefing|summary|recap|overview)\b/.test(
      text,
    )
  )
    return { tool: "board_status" };
  return null;
};

/** Spoken summary of the board: what runs, what queues, what needs you, and spend. */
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

/** What needs you or is held up, skipping work that is only waiting for a normal slot. */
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

/** Lets a plain answer be spoken while the rest of it is still being written. */
export interface LiveReply {
  /** When the words being answered began and ended, by this server's clock, if the client knew. */
  readonly spoken?: { readonly from: number | undefined; readonly to: number } | undefined;
  readonly say: (sentence: string) => Effect.Effect<void>;
  readonly said: () => string;
  /** Completes when the person has started talking again or hung up. */
  readonly gone: Effect.Effect<void>;
  readonly isGone: () => boolean;
  /**
   * The words were for the Director, so they get a reply. If that is not there about when a person
   * would start to wonder, one short phrase says that it is coming.
   */
  readonly expectReply: Effect.Effect<void>;
  /** That phrase was said. */
  readonly acknowledged: () => boolean;
}

const PLAIN_QUESTION =
  /^(?:(?:so|okay|ok|and|hey|hi|well|director)[, ]+)*(?:what|who|how|why|when|where|which|is|are|was|were|do|does|did|has|have|any|tell me|give me|explain|describe|summari[sz]e|walk me|catch me up|remind me)\b/i;

export class VoiceDirectorTools extends Context.Service<
  VoiceDirectorTools,
  {
    /** One step of a Director call: its start, a finished utterance, or its end. */
    readonly turn: (
      input: VoiceDirectorTurn,
      live?: LiveReply,
    ) => Effect.Effect<VoiceDirectorReply, VoiceConversationError>;
    /**
     * Corrects the call's memory of the last reply to what had sound. `until` is when that sound
     * ends, and `sent` is everything the screen got, which is more when the voice failed.
     */
    readonly noteSpoken?: (
      callId: string,
      text: string,
      cutOff: boolean,
      until: number,
      sent?: string,
    ) => void;
    /** Words the model chose, about to be said, so the microphone's copy of them is known. */
    readonly noteSaying?: (callId: string, sentence: string) => Effect.Effect<void>;
    /** When the sound sent so far ends, or null if unknown, and when the listener left if it did. */
    readonly notePlayed?: (callId: string, until: number | null, stoppedAt: number | null) => void;
    /**
     * For words that something else than the Director may answer. Null when they belong to the
     * Director after all: an unknown call, words to write down, a list it is going through, or its
     * own voice heard back. Words said until `spokenTo`, after its voice was gone, are a person's.
     */
    readonly interject?: (
      callId: string,
      text: string,
      spokenTo?: number,
    ) => Effect.Effect<Interjection | null>;
    /** Who the Director is now, whatever any call is doing. Null when the board does not tell. */
    readonly director?: Effect.Effect<Omit<Interjection, "take"> | null>;
    /** A sentence the Director says along with its next answer. Each one only once on a call. */
    readonly owe?: (callId: string, sentence: string) => void;
    /** How long after the person stopped speaking a reply first sounded. */
    readonly noteTime?: (callId: string, kind: "firstSound" | "replyStart", ms: number) => void;
  }
>()("t3/voice/VoiceDirectorTools") {}

export interface Interjection {
  readonly directorThreadId: ThreadId;
  readonly directorName: string;
  /**
   * Takes the turn. What the Director had asked or offered is dropped, so a later "yes" can't
   * answer it. False when the call has moved on and the Director should get the words.
   */
  readonly take: () => boolean;
  /** True once on a call opened again after a restart, for whoever then tells the person. */
  readonly cutOff?: () => boolean;
}

/** What waits for "Director, confirm": a change to the board, or something this call itself keeps. */
type PendingCall = Omit<PendingChange, "call"> & {
  readonly call:
    | PendingChange["call"]
    | { readonly tool: "app_entry" }
    | { readonly tool: "cancel_reminders"; readonly ids: ReadonlyArray<string> };
};

interface CallState {
  readonly startedAt: number;
  /** Accepted turns since call start. */
  heard: number;
  dictation: DictationMode;
  transcript: string;
  pending: PendingCall | null;
  questions: number;
  readonly done: string[];
  readonly onScreen: string[];
  lastSeenAt: number;
  offeredOpenId: string | null;
  /** What the Director just offered to do, as the order that a "yes" to `ask` stands for. */
  offer: VoiceCallBack.Offer | null;
  /** Said aloud since the last turn was written down. */
  saying: string;
  lastReferencedAgentId: string | null;
  triaging: boolean;
  lastOpenAgendaIds: ReadonlyArray<string>;
  // Preserve spoken positions across silent refreshes and completed decisions.
  presentedIds: ReadonlyArray<string>;
  readonly focus: CallFocus;
  readonly history: Array<VoiceDirectorLlm.VoiceDirectorTurnHistoryEntry>;
  /** The latest reply as remembered, so it can be corrected to what was heard. */
  lastSpoken: VoiceDirectorLlm.VoiceDirectorTurnHistoryEntry | null;
  /** The person talked over the latest reply, or it never finished playing. */
  cutOff: boolean;
  /** All of the latest reply as sent, whether or not it was heard. */
  lastSent: string;
  /** None of the latest reply had sound from here, so the device may have read it instead. */
  unvoiced: boolean;
  /** When the person took over from the latest reply, if they did. */
  stoppedAt: number | null;
  /** When the latest words that were heard ended, or will end. */
  heardUntil: number;
  /** The latest words were cut off or never heard. Unlike `cutOff`, a silent turn leaves it. */
  replyCut: boolean;
  /** The turn before this one said nothing. */
  silent: boolean;
  /** The turn before this one was the one that spoke or saved the notes in `recall.mentioned`. */
  mentionedLast: boolean;
  /** What the latest reply said about something it did, until it is known to have been heard. */
  reports: ReadonlyArray<Report>;
  /** Reports nobody heard. The next answer starts with them. */
  owed: ReadonlyArray<string>;
  /** Sentences given to `owe` on this call. */
  readonly told: Set<string>;
  /** The words before these, for when they turn out to be the first half of a sentence. */
  half: FirstHalf | null;
  readonly recall: VoiceDirectorRecall.CallRecall;
  /** The business question answered just before, so "and tomorrow?" has a subject. */
  businessAsk: BusinessAsk | null;
  /** Once one was answered on this call, the next needs no name. */
  businessAnswered: boolean;
  /** What the call was opened about, so it stays at the top of the list. */
  topicId: string | null;
  /** Ended work the latest reply tells about, until it is known to have been heard. */
  results: ReadonlyArray<VoiceWorkReports.VoiceWorkResult>;
  /** When the sound of those results ends. */
  resultsUntil: number;
  /** All of that sound was sent to someone still listening. */
  resultsSpoken: boolean;
  readonly tally: VoiceCallQuality.CallTally;
  /** The turn being answered got no answer, because what it needs is missing or out of reach. */
  missed: boolean;
  /** Words that were answered with `WHY_NOT.slow` alone. The next turn takes them in. */
  lost: { readonly text: string; readonly heard: string | undefined; until: number }[];
  /** Set when the turn being answered can answer but not act. */
  doubt: VoiceCallBack.Doubt | null;
  /** Asked whether words were for the Director, and not yet told that they were. */
  askedForMe: boolean;
  /** Told why the model can't answer, and it has not answered since. */
  toldOutage: boolean;
  /** Set while the words being answered may have been meant for somebody else in the room. */
  overheard: Overheard | null;
  /** Once a connected app was asked on this call, the next look-up needs no name. */
  appAnswered: boolean;
  /** The look-up answered last, as the person asked for it. Never what the app said. */
  appAsk: (VoiceDirectorApps.AppAsk & { readonly at: number }) | null;
  /** The turn being answered is about an app or a reminder, so its words are not kept or counted. */
  privateTurn: boolean;
  /** Reminders the greeting told, kept until the person has heard them. */
  untold: { readonly speech: string; readonly ids: ReadonlyArray<string> } | null;
  /** Who a draft message is to, or what it should say, asked for just now. */
  draftAsk: VoiceDrafts.OpenDraftAsk | null;
}

interface Overheard {
  /** What the Director and the person were just talking about. Going on about that is meant for it. */
  readonly itemId: string | null;
  readonly agentId: string | null;
  /** What it asks instead of putting something on screen. */
  offer: { readonly ask: string; readonly order: string } | null;
}

interface Report {
  readonly text: string;
  /** How many words of the reply come before it. */
  readonly from: number;
}

interface FirstHalf {
  /** As the client sent it. */
  readonly piece: string;
  readonly endedAt: number | undefined;
  /** Together with any halves before it. */
  readonly text: string;
  /** The unanswered questions before it. */
  readonly missed: ReturnType<typeof VoiceCallQuality.missedSoFar>;
  /** It did more than answer. That is never undone or done again. */
  readonly did: boolean;
  /** The one note it saved, and how it said so. The rest of the sentence belongs in that note. */
  readonly saved: { readonly id: string; readonly report: string } | null;
  /** The Director's own voice, or finished talk in the room: nothing to go on with. */
  readonly apart: boolean;
  /** How the reply before it was heard. */
  readonly heardUntil: number;
  readonly replyCut: boolean;
  /** What the call remembered before it. */
  readonly history: ReadonlyArray<VoiceDirectorLlm.VoiceDirectorTurnHistoryEntry>;
  readonly transcript: string;
  readonly lines: number;
}

const VOICE_FORGOTTEN =
  "Okay, I've forgotten your voice, and I'll listen to anyone. Say learn my voice if you change your mind.";
const VOICE_LEARNING =
  "Okay, I'm starting over. Just talk to me as usual, and I'll pick it up as we go.";
const VOICE_LEARNED =
  "I know your voice now, so I'll leave out other people around you. If you don't want that, say forget my voice.";

/** Everything else may have changed something, so its words are never run a second time. */
const ONLY_ANSWERS = new Set([
  "agent_workload",
  "app_answer",
  "arithmetic",
  "board_status",
  "business_facts",
  "calendar_lookup",
  "call_recap",
  "call_results",
  "clarify",
  "clarify_focus",
  "confirm_clarify",
  "conversational_answer",
  "item_detail",
  "knowledge_lookup",
  "lookup_more",
  "notes_unavailable",
  "open_screen_action",
  "recall_notes",
  "recent_events",
  "reminder_answer",
  "screen_walkthrough",
  "spoken_approvals_list",
  "thread_lookup",
  "whats_blocked",
]);

/**
 * Stands in for an answer with business figures or calendar titles. The call log, the call notes
 * and every model get this instead, so only the owner's own speaker and screen have the real one.
 */
const WITHHELD = "(I answered that from the business figures or the calendar.)";
/** What the log says about an entry. Its title stays with the app. */
const ENTRY_ADDED = "Added an entry to a private calendar.";
/** The same for what a connected app holds, which may be anybody's private details. */
const WITHHELD_APP = "(I answered that from a connected app.)";
/** What a model gets to know about an entry that waits for its "Director, confirm". */
const ENTRY_WAITS = `I'm ready to add an entry to a private calendar. ${CONFIRM_PROMPT}`;
const isWithheld = (text: string | undefined) => text === WITHHELD || text === WITHHELD_APP;

/** These say in `recall.changed` whether they kept or removed anything. */
const NOTE_TOOLS = new Set(["forget_notes", "remember_note"]);

const TAKES_BACK = /^(?:no|nope|not|don't|stop|wait|cancel|never|hold)$/;
/** A "no" the question itself does not have in that place, as in "say no to cancel". */
const takesBack = (text: string, question: string) => {
  const asked = `${clean(question)} .`;
  const heard = clean(text).split(" ");
  return (
    isNo(text) ||
    heard.some(
      (word, index) =>
        TAKES_BACK.test(word) && !` ${asked}`.includes(` ${word} ${heard[index + 1] ?? "."}`),
    )
  );
};

const spokenWords = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** After this long the same headline is worth hearing in full again. */
const LAST_CALL_COUNTS_MS = 12 * 60 * 60_000;
/** Calls nobody ended (a closed tab) are dropped after this; nothing waits on them. */
const CALL_IDLE_MS = 3 * 60 * 60_000;
const MAX_CALLS = 20;
const MAX_HISTORY_ENTRIES = 12;
const DROPPED = "Okay, I won't do that.";
const LEFT = "I'll leave that for now.";
const DO_IT_NOW = "Do you want me to do that now?";
const TOO_MUCH = "That was a lot at once. If it was for me, say Director first and ask again.";
const READ_IT_OUT = "Did you want me to read that out?";
const STATUS_ORDER = "Director, what's running?";
const WAS_THAT_FOR_ME = "Was that for me?";
const DO_WHAT = "What would you like me to do?";
const NOT_TOLD = "If that was for me, say Director first and ask again.";
const LISTENING = "I'm listening. What would you like me to do?";
/** Only for a turn that ended without a known reason. */
const LOST = "Sorry, I lost that one. Can you say it again?";
/** Why there is no answer, in words that say what to do about it. */
const WHY_NOT: Record<VoiceDirectorLlm.LlmFailure, string> = {
  not_set_up:
    "That needs a language model, and I don't have one that's set up and working. I can still read the board, take simple changes like pause or approve, or open the Director thread.",
  unavailable:
    "I can't reach my language model right now, so I can't answer that. I can still read the board and take simple changes.",
  slow: "My language model took too long to answer that. Please ask me again.",
  rejected:
    "I had an answer, but I couldn't check it against what I know, so I didn't say it. Try asking it a different way.",
  unclear: "I didn't follow that. Can you say it another way?",
  too_long: "That was too much at once. Can you ask for one part at a time?",
  too_much:
    "There's more on the board than my language model can take in, so I can't answer that. I can still read the board and take simple changes.",
};
/** How each one counts, so that a good reason is never taken for an answer. Too long is one. */
const COUNTS_AS: Record<VoiceDirectorLlm.LlmFailure, VoiceCallQuality.TurnFailure | null> = {
  not_set_up: "refused",
  unavailable: "refused",
  too_much: "refused",
  slow: "timedOut",
  rejected: "lost",
  unclear: "lost",
  too_long: null,
};
const TRY_AGAIN = "Ask me again and I'll give it another try.";
const APP_TOO_SLOW: VoiceDirectorApps.AppAnswer = {
  kind: "failed",
  reason: "slow",
  speech: "That took too long to look up.",
};
const NO_FURTHER = "That's as far as I got with it.";
/** How a request to an app or for a reminder ends when it came to nothing. */
const UNDONE: ReadonlyArray<readonly [ending: string, VoiceCallQuality.TurnFailure]> = [
  [TRY_AGAIN, "timedOut"],
  [NO_FURTHER, "refused"],
  [VoiceDirectorApps.SAME_ENTRY_AGAIN, "refused"],
  [VoiceDirectorReminders.REMINDERS_OUT, "refused"],
];
export const failedAs = (speech: string): VoiceCallQuality.TurnFailure | null => {
  if (speech.endsWith(LOST)) return "lost";
  for (const [ending, failure] of UNDONE) if (speech.endsWith(ending)) return failure;
  for (const why of Object.keys(WHY_NOT) as Array<VoiceDirectorLlm.LlmFailure>)
    if (speech.endsWith(WHY_NOT[why])) return COUNTS_AS[why];
  return null;
};
/** These stay true for the next question too. */
const LASTS = new Set<VoiceDirectorLlm.LlmFailure | null>([
  "not_set_up",
  "unavailable",
  "too_much",
]);
/** How long looking for something in more places may take, answer included, and searching alone. */
const ELSEWHERE_TIMEOUT = "2500 millis";
const SEARCH_MS = 900;
/** Asks before acting on an order. A password is never read out, not even to ask about it. */
const askToDo = (order: string) => (neverByVoice(order) === "secrets" ? DO_IT_NOW : sayBack(order));
/** "Why don't you start it?" is a question only in form. */
const SUGGESTS = /^(?:why (?:don't|not|can't|won't)|how about|what about|what if)\b/;
/** An order that can only be answered, so acting on it by mistake changes nothing. */
const onlyAsks = (order: string) => {
  const words = order.replace(/^Director, /, "");
  return (
    PLAIN_QUESTION.test(words) &&
    (!isRequest(words) || asksToBeTold(words)) &&
    !SUGGESTS.test(clean(words)) &&
    laterStep(words) === null &&
    !neverByVoice(words)
  );
};
/** Asks to see something, so what it names may be a page, a thread or an entry in the calendar. */
const SHOWS =
  /^(?:(?:please|can you|could you|will you|would you) )*(?:show|pull up|bring up) (?:me |us )?(?:the |my |our )?(.+?)(?: please)?$/;
const OPENS =
  /^(?:(?:please|can you|could you|will you|would you) )*(?:open|show|pull up|bring up)\b/;
/** The second half of a question, which an answer covers without naming it. */
const ASKS_FOR_MORE =
  /^(?:(?:tell|give|show|let|remind) (?:me|us)|read|explain|look|check|find|get|go|review)\b/i;
/** Notes keep the whole sentence, and these replies already say that nothing was done. */
const NO_STEP_LEFT = new Set([
  "clarify",
  "draft_card",
  "forget_notes",
  "remember_note",
  "reminder",
  "reminder_answer",
]);
/** "Remind me to cancel the gym" is about a reminder, whatever it is that has to be cancelled. */
const REMINDS_ME = /\b(?:remind me|don['’]t let me forget)\b/i;
/** "Is she paid?", "what's their number?", "and her email?": about whoever was just looked up. */
const ASKS_ON = /\b(?:he|she|they|him|her|hers|his|them|their|theirs|it|its)\b|\bthat$/;
/** The clock and the weather are "it" too, and nobody who was looked up. "What day is it on?" is. */
const ASKS_THE_CLOCK =
  /\b(?:what|which) (?:time|day|date|month|year)(?: of the \w+)? is it(?: (?:today|now|right now|there|here))?$|\b(?:hot|cold|warm|late|early) is it\b|\bis it (?:going to )?(?:rain|raining|snow|snowing|hot|cold|warm|sunny)\b/;
const ASKS_ON_WITH = /^(?:and )?(?:what|how) about\b|^and (?:he|she|they|his|hers?|theirs?|its)\b/;
const MAX_ASKS_ON_WORDS = 3;
/** How long an offer, or a question that leans on a reply that was cut off, still counts. */
const FOLLOW_UP_MS = 20_000;
/** The rest of a saved sentence follows its first half this soon, or it is other talk. */
const GOES_ON_WITHIN_MS = 3000;
/** Close enough to time words the device read, or never got to. */
const SPOKEN_CHARACTER_MS = 60;
/** Hearing this much of a report is hearing it: "Done. I paused the". */
const REPORT_WORDS = 4;
/** At most this much news of ended work at once. The rest is kept for when it is asked for. */
const RESULTS_AT_ONCE = 2;
/** After the sound ends, an interruption may still be on its way with what was heard. */
const RESULTS_HEARD_AFTER_MS = 60_000;
const ASKS_RESULTS =
  /^(?:(?:so|ok|okay|and|hey|director|tell me) )*(?:(?:what(?:'s| is| has)?|(?:is|has|did) anything|anything) else(?: is| has| did you)? (?:finish(?:ed)?|done|failed|ended|completed|stuck)|what(?:'s| has)? finished)(?: (?:yet|now|today|so far|since (?:then|last time|my last call|the last call)))?$/;
const NOTHING_WAITS = "Nothing is waiting for a yes now, so I did nothing.";
const directorSuggestions = (input: Parameters<typeof buildContextualSuggestions>[0]) =>
  input.pending
    ? ["Director, Confirm", "No, Cancel", "Tell Me More"]
    : buildContextualSuggestions(input);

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
  /^(?:wait,?\s*)?(?:repeat that|say that again|what did you say|pardon|what does that do|what would that do|what happens if i say yes|which one|which item|which agent|who is that for|why|tell me more|what's the question|what is the question|explain that|wait why)[?.!]*$/i;

const describePendingClarification = (
  pending: PendingCall,
  board: DirectorBoard,
  agentNames: AgentNames,
): string => {
  const call = pending.call;
  switch (call.tool) {
    case "answer_escalation": {
      if (call.note) return pending.readBack;
      const item = board.items.find((entry) => entry.id === call.itemId);
      const who = item?.laneAgentId ? agentNames.get(item.laneAgentId) : undefined;
      const question = item?.question ? ` It asks: ${item.question}` : "";
      const action =
        call.decision === "approve"
          ? "approve"
          : call.decision === "cancel"
            ? "decline"
            : "run again";
      return `I'm ready to ${action} "${call.title}"${who ? ` for ${who}` : ""}.${question} ${CONFIRM_PROMPT}`;
    }
    case "cancel_item": {
      const item = board.items.find((entry) => entry.id === call.itemId);
      const who = item?.laneAgentId ? agentNames.get(item.laneAgentId) : undefined;
      return `I'm ready to cancel "${call.title}"${who ? ` with ${who}` : ""}${call.running ? ", which will stop the work running on it" : ""}. ${CONFIRM_PROMPT}`;
    }
    case "pause_all":
      return `I'm ready to pause the Director so no new work starts while running work finishes. ${CONFIRM_PROMPT}`;
    case "resume_all":
      return `I'm ready to resume the Director so queued work can start again. ${CONFIRM_PROMPT}`;
    case "pause_agent":
      return `I'm ready to pause ${call.agentName}, so no new work starts in that lane. ${CONFIRM_PROMPT}`;
    case "resume_agent":
      return `I'm ready to resume ${call.agentName} so queued work can start. ${CONFIRM_PROMPT}`;
    default:
      return pending.readBack;
  }
};

const make = Effect.gen(function* () {
  const store = yield* DirectorStore.DirectorStore;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  const settings = yield* ServerSettingsService;
  const crypto = yield* Crypto.Crypto;
  const approvalsOpt = yield* Effect.serviceOption(AgentApprovals.AgentApprovals);
  const llmOpt = yield* Effect.serviceOption(VoiceDirectorLlm.VoiceDirectorLlm);
  const providersOpt = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const projectsOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const managedFoldersOpt = yield* Effect.serviceOption(
    ManagedProjectFolders.ManagedProjectFolders,
  );
  const threadLaunchOpt = yield* Effect.serviceOption(ThreadLaunch.ThreadLaunchService);
  const threadManagementOpt = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  const businessOpt = yield* Effect.serviceOption(VoiceBusinessFacts.VoiceBusinessFacts);
  const workOpt = yield* Effect.serviceOption(VoiceWorkReports.VoiceWorkReports);
  const qualityOpt = yield* Effect.serviceOption(VoiceCallQuality.VoiceCallQuality);
  const lockOpt = yield* Effect.serviceOption(VoiceLock.VoiceLock);
  const appsOpt = yield* Effect.serviceOption(VoiceDirectorApps.VoiceDirectorApps);
  const remindersOpt = yield* Effect.serviceOption(VoiceDirectorReminders.VoiceDirectorReminders);
  const scope = yield* Effect.scope;
  const ownNames = yield* readOwnNames;
  const calls = new Map<string, CallState>();
  const ended = VoiceCallBack.endedCalls();
  /** What waited when the last call opened. Kept in memory only; a restart just forgets it. */
  let lastCall: { readonly at: number; readonly agenda: LastCallAgenda } | null = null;
  /** Ended, with a record that is not on disk yet, so a forget still reaches its words. */
  const closing = new Set<CallState>();
  const recall = yield* VoiceDirectorRecall.make(calls, closing);
  const track = (request: VoiceWorkReports.VoiceWorkRequest) =>
    Option.isSome(workOpt) ? workOpt.value.track(request) : Effect.void;
  // Keep confirmations ordered within a call. A slow model in another call
  // must not block a greeting, a board refresh or a hangup. Spoken commands
  // still serialize across calls so two changes cannot race on one board.
  const callLocks = yield* RcMap.make({ lookup: (_callId: string) => Semaphore.make(1) });
  const commands = yield* Semaphore.make(1);
  /** Who has `commands`, by call. Turns of one call never overlap. */
  const leases = new Map<string, { held: boolean }>();
  const withBoard = <A, E, R>(callId: string, work: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* restore(commands.take(1));
        const lease = { held: true };
        leases.set(callId, lease);
        return yield* restore(work).pipe(
          Effect.ensuring(
            Effect.suspend(() => {
              leases.delete(callId);
              return lease.held ? commands.release(1) : Effect.void;
            }),
          ),
        );
      }),
    );
  /** Lets the other calls go on while this one waits for an app, which nothing here can hurry. */
  const withoutBoard = <A, E, R>(callId: string, wait: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const lease = leases.get(callId);
        if (!lease?.held) return yield* restore(wait);
        lease.held = false;
        yield* commands.release(1);
        const waited = yield* Effect.exit(restore(wait));
        yield* restore(commands.take(1));
        lease.held = true;
        return yield* waited;
      }),
    );
  const storage = () => new VoiceConversationError({ reason: "storage" });

  const enabled = settings.getSettings.pipe(
    Effect.mapError(storage),
    Effect.flatMap((value) =>
      value.director2.voiceDirectorCall
        ? Effect.void
        : Effect.fail(new VoiceConversationError({ reason: "disabled" })),
    ),
  );
  const businessEnabled = settings.getSettings.pipe(
    Effect.map(({ director2 }) => director2.voiceDirectorBusinessFacts),
    Effect.orElseSucceed(() => false),
  );
  const appNames = settings.getSettings.pipe(
    Effect.map(connectedAppNames),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  const sharedBrowserEnabled = settings.getSettings.pipe(
    Effect.map(({ director2 }) => director2.sharedBrowser),
    Effect.orElseSucceed(() => false),
  );
  /**
   * "Say that again" gets the same question answered afresh, since the words were not kept. While
   * something waits for a yes, it is that question which is repeated.
   */
  const businessAskIn = (
    call: CallState,
    text: string,
    now: number,
    facts: VoiceBusinessFacts.BusinessFacts | null,
  ) => {
    // The first step only: `finish` says what is left of a longer request.
    const words = laterStep(text)?.first ?? text;
    return call.businessAsk &&
      !call.pending &&
      !call.recall.pendingForget &&
      VoiceDirectorRecall.asksAgain(words)
      ? call.businessAsk
      : parseBusinessAsk(
          words,
          now,
          call.businessAsk,
          call.recall.timeZone,
          facts?.version === 2 ? (facts.figures ?? []) : null,
        );
  };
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

  const guard = (call: CallState, sentence: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      speaks(call.recall.spoken, sentence, now, "model");
    });
  const sayGuarded = (call: CallState, sentence: string, live: LiveReply) =>
    guard(call, sentence).pipe(Effect.andThen(live.say(sentence)));

  /** The same live reply, with `words` said before anything else it says. */
  const opening = (call: CallState, live: LiveReply, words: () => string) => {
    let told = "";
    const tell = Effect.suspend(() => {
      if (told) return Effect.void;
      told = words();
      return told ? sayGuarded(call, told, live) : Effect.void;
    });
    return {
      tell,
      told: () => told !== "",
      live: {
        ...live,
        say: (sentence: string) => tell.pipe(Effect.andThen(live.say(sentence))),
        said: () => {
          const said = live.said();
          return said.startsWith(told) ? said.slice(told.length).trim() : "";
        },
      } satisfies LiveReply,
    };
  };

  /**
   * `aside` marks an answer to a question nobody addressed to the Director; `withheld` is what
   * stands in for one whose words are kept out of the log and away from every model.
   */
  const recordTurn = (
    call: CallState,
    userText: string,
    speech: string,
    {
      aside = false,
      withheld = null,
      mayOffer = false,
    }: { aside?: boolean; withheld?: string | null; mayOffer?: boolean } = {},
  ) => {
    const trimmedUser = userText.trim();
    const trimmedSpeech = speech.trim();
    if (trimmedUser) call.history.push({ role: "user", text: trimmedUser });
    const fromNotes = VoiceDirectorRecall.record(
      call.recall,
      aside ? "" : trimmedUser,
      trimmedSpeech,
    );
    if (aside) VoiceDirectorRecall.answeredAside(call.recall);
    const kept = withheld && trimmedSpeech ? withheld : trimmedSpeech;
    call.lastSpoken = kept
      ? { role: "assistant", text: kept, ...(fromNotes && !withheld ? { fromNotes } : {}) }
      : null;
    call.lastSent = trimmedSpeech;
    // "Should I merge it?" read out of a note or the board is somebody else's question.
    call.offer = mayOffer && !fromNotes && !withheld ? offerIn(trimmedSpeech) : null;
    call.saying = "";
    call.unvoiced = false;
    call.stoppedAt = null;
    call.cutOff = false;
    if (call.lastSpoken) call.history.push(call.lastSpoken);
    // The client transcript may contain private asides and literal dictation.
    call.transcript = [
      call.transcript,
      !call.privateTurn && trimmedUser && `User: ${trimmedUser}`,
      kept && `Voice: ${kept}`,
    ]
      .filter(Boolean)
      .join("\n")
      .slice(-20000);
    while (call.history.length > MAX_HISTORY_ENTRIES) call.history.shift();
  };

  const replaceSpoken = (call: CallState, text: string) => {
    const previous = call.lastSpoken;
    if (!previous || previous.text === text || isWithheld(previous.text)) return;
    const index = call.history.lastIndexOf(previous);
    const next = text ? { ...previous, text } : null;
    if (index >= 0) call.history.splice(index, 1, ...(next ? [next] : []));
    const line = `Voice: ${previous.text}`;
    if (call.transcript.endsWith(line))
      call.transcript = `${call.transcript.slice(0, -line.length)}${next ? `Voice: ${text}` : ""}`;
    call.lastSpoken = next;
  };
  /** Remembers that `words` came before `speech`, whether or not this turn has recorded `speech`. */
  const startSpokenWith = (
    call: CallState,
    words: string,
    speech: string,
    before: CallState["lastSpoken"],
  ) => {
    if (call.lastSpoken && call.lastSpoken !== before) {
      call.lastSent = `${words} ${call.lastSent}`;
      replaceSpoken(call, `${words} ${call.lastSpoken.text}`);
    } else recordTurn(call, "", `${words} ${speech}`);
  };
  /** How many words of the last reply were heard. */
  const wordsReached = (call: CallState, heard: string | undefined) => {
    if (heard === undefined) return call.cutOff ? 0 : Infinity;
    const sent = spokenWords(call.lastSent).split(" ");
    const words = spokenWords(heard).split(" ");
    const differs = words.findIndex((word, index) => word !== sent[index]);
    return differs < 0 ? words.length : differs;
  };
  /** Marks the ended work whose whole sentence was heard as told. The rest stays news. */
  const settleResults = (call: CallState, heard: string | undefined) =>
    Effect.suspend(() => {
      if (call.results.length === 0 || Option.isNone(workOpt)) return Effect.void;
      const sent = ` ${spokenWords(call.lastSent)} `;
      const reached = wordsReached(call, heard);
      const told = call.results.filter(({ sentence }) => {
        const words = ` ${spokenWords(sentence)} `;
        const at = sent.indexOf(words);
        return (
          at >= 0 &&
          reached >=
            sent
              .slice(0, at + words.length)
              .trim()
              .split(" ").length
        );
      });
      call.results = [];
      return workOpt.value.settle(call.recall.callId, told);
    });
  /** The same when nobody said what was heard: only sound known to have been played counts. */
  const settleUnasked = (call: CallState, now: number) =>
    settleResults(call, call.resultsSpoken && now >= call.resultsUntil ? undefined : "");
  /** The next results for this call, and the words for them. Nothing while the switch is off. */
  const takeResults = (call: CallState, limit: number) =>
    Option.isNone(workOpt)
      ? Effect.succeed({ results: [], more: 0 })
      : workOpt.value.take(call.recall.callId, limit, call.topicId ?? undefined);
  /**
   * Watches a reply with results, so they count as told even if nothing follows on this call.
   * Without word that they were played, the next call may say them, unless this one goes on.
   */
  const tellsResults = (
    call: CallState,
    results: CallState["results"],
    speech: string,
    now: number,
  ) => {
    call.results = results;
    call.resultsSpoken = false;
    // Corrected by `noteSpoken` once the sound has been sent.
    call.resultsUntil = now + speech.length * SPOKEN_CHARACTER_MS;
    if (results.length === 0) return Effect.void;
    return Effect.gen(function* () {
      while (call.results === results) {
        const at = yield* Clock.currentTimeMillis;
        const left = call.resultsUntil + RESULTS_HEARD_AFTER_MS - at;
        if (left <= 0)
          return yield* call.resultsSpoken || Option.isNone(workOpt)
            ? settleResults(call, undefined)
            : workOpt.value.settle(call.recall.callId, []);
        yield* Effect.sleep(left);
      }
    }).pipe(Effect.forkDetach, Effect.asVoid);
  };
  /** Sorts what the last reply reported into heard and still owed. */
  const settleReports = (call: CallState, heard: string | undefined) => {
    const reached = wordsReached(call, heard);
    const missed = call.reports.filter(
      ({ text, from }) =>
        reached < from + Math.min(REPORT_WORDS, spokenWords(text).split(" ").length),
    );
    call.owed = [...call.owed, ...missed.map(({ text }) => text)];
    call.reports = [];
  };
  const noteSpoken = (
    callId: string,
    text: string,
    cutOff: boolean,
    until: number,
    sent = text,
  ) => {
    const call = calls.get(callId);
    if (!call) return;
    const lost = call.lost.at(-1);
    // Not in the record yet, so this is not about the reply that is the last one there.
    if (lost && sent.trim().endsWith(WHY_NOT.slow)) {
      lost.until = until;
      return;
    }
    call.cutOff = cutOff;
    call.replyCut = cutOff;
    call.heardUntil = until;
    const heard = text.trim();
    call.resultsUntil = until;
    call.resultsSpoken = !cutOff && heard !== "";
    if (!call.lastSpoken) return;
    call.lastSent = sent.trim();
    call.unvoiced = !heard && call.lastSent !== "";
    replaceSpoken(call, heard);
  };
  const noteSaying = (callId: string, sentence: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const call = calls.get(callId);
      if (!call || !sentence) return Effect.void;
      // What was said before this can no longer be in the room, so its words are a person's again.
      if (call.recall.spoken.every(({ until }) => until <= now)) call.saying = "";
      call.saying = `${call.saying} ${sentence}`.slice(-2000);
      return guard(call, sentence);
    });
  const notePlayed = (callId: string, until: number | null, stoppedAt: number | null) => {
    const call = calls.get(callId);
    if (!call) return;
    // A listener that left may still be playing what it was sent, so all of that stays guarded.
    if (until !== null) played(call.recall.spoken, until);
    call.stoppedAt = stoppedAt;
  };
  const director = store.board.pipe(
    Effect.flatMap(({ directorAgentId }) =>
      directorAgentId === null ? Effect.succeed(null) : agents.read(directorAgentId),
    ),
    Effect.map((agent) =>
      agent?.primaryThreadId
        ? {
            directorThreadId: ThreadId.make(agent.primaryThreadId),
            directorName: agent.profile.name,
          }
        : null,
    ),
    Effect.orElseSucceed(() => null),
  );
  /** Whether the person still has to hear that the call was cut off. From here on they do not. */
  const takeCutOff = (call: CallState) => {
    const was = call.owed.includes(VoiceCallBack.CUT_OFF);
    if (was) call.owed = call.owed.filter((sentence) => sentence !== VoiceCallBack.CUT_OFF);
    return was;
  };
  const interject = Effect.fn("VoiceDirectorTools.interject")(function* (
    callId: string,
    text: string,
    spokenTo?: number,
  ) {
    const open = (now: number) => {
      const call = calls.get(callId);
      return call !== undefined &&
        call.dictation === null &&
        !call.triaging &&
        !(
          maySound(call.recall.spoken, spokenTo, now) &&
          VoiceDirectorRecall.heardItself(call.recall, text, true, now)
        )
        ? call
        : null;
    };
    const now = yield* Clock.currentTimeMillis;
    // Computer commands come before the Director, also right after a restart.
    if (!calls.has(callId) && !ended.has(callId))
      yield* runTurn({ callId, action: "check_in" }, undefined, undefined).pipe(Effect.ignore);
    if (open(now) === null) return null;
    const who = yield* director;
    if (who === null) return null;
    const take = () => {
      const call = open(now);
      if (call === null) return false;
      call.lastSeenAt = now;
      call.pending = null;
      call.recall.pendingForget = null;
      call.offeredOpenId = null;
      call.offer = null;
      call.half = null;
      return true;
    };
    const cutOff = () => {
      const call = calls.get(callId);
      return call !== undefined && takeCutOff(call);
    };
    return { ...who, take, cutOff };
  });
  /** Shortens the last reply to the part the person says they heard, when it is a part of it. */
  const noteHeard = (call: CallState, heard: string) => {
    const part = spokenWords(heard);
    if (call.silent) {
      // There was nothing to hear, so this says nothing about the reply before it.
      call.cutOff = true;
      return;
    }
    if (call.unvoiced && part && part === spokenWords(call.lastSent)) {
      // The server's voice failed and the device read all of it instead.
      call.unvoiced = false;
      call.cutOff = false;
      call.replyCut = false;
      call.heardUntil += call.lastSent.length * SPOKEN_CHARACTER_MS;
      if (isWithheld(call.lastSpoken?.text)) return;
      call.lastSpoken = {
        role: "assistant",
        text: call.lastSent,
        ...(call.recall.lastFromNotes ? { fromNotes: true } : {}),
      };
      call.history.push(call.lastSpoken);
      call.transcript = `${call.transcript.trimEnd()}\nVoice: ${call.lastSent}`.trim();
      return;
    }
    call.cutOff = true;
    const known = call.replyCut;
    if (!part) {
      call.replyCut = true;
      call.heardUntil = Number.NEGATIVE_INFINITY;
    }
    const spoken = isWithheld(call.lastSpoken?.text) ? call.lastSent : call.lastSpoken?.text;
    if (!spoken) return;
    const whole = spokenWords(spoken);
    if (part === whole || !`${whole} `.startsWith(part ? `${part} ` : "")) return;
    if (part && !known) {
      call.replyCut = true;
      call.heardUntil -= (whole.length - part.length) * SPOKEN_CHARACTER_MS;
    }
    // The device stopped where it says, so nothing sent after that was ever in the room.
    if (call.stoppedAt !== null) cutShort(call.recall.spoken, call.stoppedAt);
    replaceSpoken(
      call,
      part ? `${heard.trim()} (cut off here by the owner)` : "(cut off by the owner before a word)",
    );
  };

  /** A reply was just decided. How much of it was heard, and until when, is known later. */
  const spokeAt = (call: CallState, now: number) => {
    call.heardUntil = now;
    call.replyCut = false;
    call.silent = false;
    call.mentionedLast = false;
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

  /**
   * Changes that can hand work to the general-purpose dispatcher, which may pick another account or
   * a paid model. A spoken yes cannot authorize that.
   */
  const startsJobs = (change: ChangeCall, target: DirectorItem | null | undefined) =>
    change.tool === "resume_all" ||
    change.tool === "resume_agent" ||
    change.tool === "dispatch_item" ||
    change.tool === "delegate_item" ||
    change.tool === "retry_item" ||
    (change.tool === "reassign_item" && !change.waiting) ||
    (change.tool === "answer_escalation" &&
      change.decision !== "cancel" &&
      !(change.decision === "approve" && target?.questionKind === "confirm_done"));

  /** Same hard-stop policy the Director uses everywhere: never crossed by voice. */
  const screenForChange = (change: ChangeCall, board: DirectorBoard) => {
    const item =
      "itemId" in change ? board.items.find((entry) => entry.id === change.itemId) : null;
    const note = "note" in change ? change.note : undefined;
    const actingOnItem =
      change.tool === "retry_item" ||
      change.tool === "delegate_item" ||
      change.tool === "reassign_item" ||
      (change.tool === "answer_escalation" && (change.decision !== "cancel" || note));
    if (item && actingOnItem) {
      const safety = checkSpokenApprovalSafety({
        requestKind: "command",
        prompt: [item.title, item.question, item.spec, note].join("\n"),
      });
      if (
        item.questionKind === "allow" ||
        // A note would reach the writer of a draft as an instruction.
        (note && isDraftItem(item)) ||
        !safety.allowedByVoice ||
        neverByVoice(`${item.title} ${item.question ?? ""} ${note ?? ""}`)
      )
        return safety.reason ?? "Review this decision on screen.";
      const stop =
        itemStopCheck(item) ?? itemHardStop(item.question ?? "") ?? itemHardStop(note ?? "");
      if (stop) return hardStopQuestion(item.title, stop);
    }
    const stop = hardStopFor(toCommand(change), item);
    const label = "title" in change ? change.title : (item?.title ?? "This request");
    return stop ? hardStopQuestion(label, stop) : null;
  };

  const trackChangeReference = (call: CallState, changeCall: ChangeCall) => {
    if ("itemId" in changeCall) {
      focusOn(call.focus, changeCall.itemId);
    }
    if ("agentId" in changeCall) {
      call.lastReferencedAgentId = changeCall.agentId;
    } else if (changeCall.tool === "dispatch_item" && changeCall.laneAgentId) {
      call.lastReferencedAgentId = changeCall.laneAgentId;
    }
  };

  /** Who writes a draft: the Director's own agent, or else the first one ready to work. */
  const draftWriter = (directorAgentId: string | null) =>
    agents.list.pipe(
      Effect.map((entries) => {
        const ready = entries.filter(
          (agent) => !agent.archivedAt && agent.recovery.disposition === "ready",
        );
        return ready.find((agent) => agent.profile.id === directorAgentId) ?? ready[0] ?? null;
      }),
      Effect.orElseSucceed(() => null),
    );

  /**
   * One card for one draft message, waiting for its approval on screen. Nothing is started, written
   * or sent from here, and no words said on a call approve it.
   */
  const putDraftCard = (
    call: CallState,
    callId: string,
    ask: VoiceDrafts.DraftAsk,
    board: DirectorBoard,
    off: string | null,
    now: number,
  ) =>
    Effect.gen(function* () {
      const told = (speech: string) => reply({ handled: true, tool: "draft_card", speech });
      if (off !== null) return told(off);
      const writer = yield* draftWriter(board.directorAgentId);
      if (writer === null) return told(VoiceDrafts.NO_WRITER);
      const request = VoiceDrafts.complete(ask);
      if (request === null) {
        call.draftAsk = { ask, at: now };
        const question = VoiceDrafts.askForRest(ask);
        return told(
          ask.asksToSend
            ? `${VoiceDrafts.NEVER_SENDS} I can put a draft card there. ${question}`
            : question,
        );
      }
      const title = draftTitle(request);
      const shown = (itemId: DirectorItemId, speech: string) => {
        focusOn(call.focus, itemId);
        return {
          ...told(speech),
          screen: { title, detail: draftQuestion(request) },
          actions: [{ kind: "open_item" as const, itemId, label: "Open the Draft Card" }],
        };
      };
      const key = draftKey(draftSpec(request));
      const made = VoiceDrafts.standingDrafts(board.items, call.startedAt).find(
        (item) => draftKey(item.spec) === key,
      );
      if (made) return shown(made.id, VoiceDrafts.cardStands(made));
      const itemId = yield* store
        .createDraft(request, writer.profile.id)
        .pipe(Effect.mapError(storage));
      call.onScreen.push(title);
      yield* track({
        callId,
        kind: "session",
        threadId: directorItemThreadId(itemId),
        title,
        askedAtMs: now,
      });
      const speech = VoiceDrafts.cardMade(request, ask.asksToSend);
      return shown(itemId, board.paused ? `${speech} ${VoiceDrafts.STARTS_AFTER_PAUSE}` : speech);
    });

  /** Talk in the room leaves nothing on anybody's screen until the person says it was meant. */
  const askIfMeant = (overheard: Overheard, utteranceText: string) => {
    const order = asOrder(utteranceText);
    const ask = order === null ? null : askToDo(order);
    if (ask !== null && order !== null) overheard.offer = { ask, order };
    return reply({
      handled: true,
      tool: "clarify",
      speech: ask ?? (order === null ? DO_WHAT : TOO_MUCH),
    });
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
      const item =
        "itemId" in changeCall ? board.items.find((entry) => entry.id === changeCall.itemId) : null;
      const { overheard } = call;
      if (
        overheard &&
        (question || startsJobs(changeCall, item)) &&
        !("itemId" in changeCall && changeCall.itemId === overheard.itemId) &&
        !("agentId" in changeCall && changeCall.agentId === overheard.agentId)
      )
        return askIfMeant(overheard, utteranceText);
      if (question) {
        return yield* toScreen(
          call,
          utteranceText,
          "That needs a decision on screen. I've put it there for you.",
          "hard_stop",
          question,
        );
      }
      if (changeCall.tool === "resume_all" || changeCall.tool === "resume_agent") {
        return yield* toScreen(
          call,
          utteranceText,
          "Resuming could start jobs outside local-only processing. Review it on screen.",
          "local_only",
          readBack(changeCall, agentsList),
        );
      }
      trackChangeReference(call, changeCall);
      const speech = readBack(changeCall, agentsList);
      // Asking for a yes that could only be refused afterwards would waste it.
      if (startsJobs(changeCall, item)) {
        return yield* toScreen(
          call,
          utteranceText,
          "I can't guarantee local-only processing for that job, so it has to start on screen. I've put it there, ready for you.",
          "local_only",
          speech.replace(CONFIRM_PROMPT, "").trim(),
        );
      }
      const token = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
      call.pending = {
        token,
        ...(item ? { itemRevision: item.revision } : {}),
        call: changeCall,
        readBack: speech,
        heardAtReadBack: call.heard,
        expiresAt: now + CONFIRM_TTL_MS,
      };
      return reply({ handled: true, tool: changeCall.tool, speech, pending: true });
    });

  const utterance = (
    call: CallState,
    rawText: string,
    now: number,
    receivedToken: string | undefined,
    live?: LiveReply,
    tapped?: string,
    /** The order the Director offered itself, now that the person said yes to it. */
    accepted = false,
  ): Effect.Effect<VoiceDirectorReply, VoiceConversationError> =>
    Effect.gen(function* () {
      const cutOff = call.cutOff;
      call.cutOff = false;
      const offer = call.offer;
      call.offer = null;
      const recallOn = yield* recall.enabled;
      const businessOn = Option.isSome(businessOpt) && (yield* businessEnabled);
      const guarding = recallOn || businessOn || live !== undefined;
      VoiceDirectorRecall.setOn(call.recall, recallOn, guarding);
      const forgetToken = recallOn ? call.recall.pendingForget?.token : undefined;
      // The file can name its own figures, so what counts as asking for one is read from it.
      const businessFacts =
        businessOn && Option.isSome(businessOpt) ? yield* businessOpt.value.read : null;
      const asksBusiness = businessOn && businessAskIn(call, rawText, now, businessFacts) !== null;
      // Anyone in the room can ask, so a first question that only its subject would let in needs
      // the name. One the listener takes as a request anyway is answered below, never by a model.
      const mayAskBusiness = call.businessAnswered || isAddressed(rawText);
      // The greeting offers these words, so they need no name.
      const asksResults =
        ASKS_RESULTS.test(clean(rawText)) &&
        Option.isSome(workOpt) &&
        (yield* workOpt.value.switchedOn);
      const { callId, timeZone } = call.recall;
      const forBoard = (words: string, titles: ReadonlyArray<string>) =>
        parseChangeIntent(words, live !== undefined, titles) !== null ||
        parseReadIntent(words) !== null ||
        parseSpokenApprovalIntent(words) !== null;
      const reminderTurn = (words: string, titles: ReadonlyArray<string>) => ({
        callId,
        text: words,
        now,
        timeZone,
        addressed: isAddressed(rawText),
        claimed: forBoard(words, titles) || neverByVoice(words) !== null,
      });
      const answersReminder =
        call.dictation === null &&
        Option.isSome(remindersOpt) &&
        remindersOpt.value.answers(reminderTurn(rawText, []));
      // Once an app answered on this call, asking it something else needs no name.
      const asksApp =
        call.appAnswered &&
        call.dictation === null &&
        Option.isSome(appsOpt) &&
        (yield* appsOpt.value.wants({ text: rawText, stage: "first" }));
      // An answer about a draft needs the name, unless these words are known to be the owner's.
      // Anything else said in the room leaves the question open.
      const openDraft = call.draftAsk;
      const toDraft =
        openDraft !== null &&
        (isAddressed(rawText) ||
          (Option.isSome(lockOpt) && (yield* lockOpt.value.whoSaid(rawText)).by === "owner"));
      const answersDraft =
        toDraft &&
        now - openDraft.at < VoiceDrafts.DRAFT_ANSWER_MS &&
        call.dictation === null &&
        VoiceDrafts.canAnswerDraft(rawText) &&
        !REMINDS_ME.test(rawText) &&
        !(isAddressed(rawText) && forBoard(rawText, []));
      // "Slack, can you hear me?" calls no one. What is connected here is read, not written down.
      const own = yield* ownNames;
      const connected = yield* appNames;
      const apps = [...connected, ...own.spoken];
      const classified = classifyDirectorTurn(rawText, {
        dictation: call.dictation,
        offeredOpen: !call.pending && call.offeredOpenId !== null,
        triaging: call.triaging,
        recallAsk: asksBusiness
          ? mayAskBusiness
          : asksResults ||
            answersReminder ||
            answersDraft ||
            asksApp ||
            (recallOn && VoiceDirectorRecall.asksForRecall(call.recall, rawText, now)),
        natural: live !== undefined,
        apps,
        owner: own.owner,
      });
      const heardTurn =
        accepted && classified.kind === "ignore"
          ? ({ kind: "request", text: rawText } as const)
          : classified;
      /** The button under the whole wording of the very question that waits, read out or not. */
      const readOnScreen =
        tapped !== undefined &&
        heardTurn.kind === "confirmation" &&
        tapped === (call.pending?.token ?? forgetToken);
      const stale = tapped !== undefined && !readOnScreen;
      // A yes to words that were cut off, or to another question, asks to hear this one again.
      const unheard = stale || (cutOff && !readOnScreen);
      if (call.recall.pendingForget && (unheard || readOnScreen))
        Object.assign(call.recall.pendingForget, { unheard, tapped: readOnScreen });
      const from = live?.spoken?.from;
      const short = live !== undefined && tooShortToTell(rawText);
      /** What the microphone can have picked up: after the sound ended, only its last words. */
      const audible =
        short &&
        from !== undefined &&
        call.recall.spoken.length > 0 &&
        !mayEcho(call.recall.spoken, from, 0)
          ? lastWords(call.lastSent)
          : `${call.lastSent} ${call.saying}`;
      /** Anything the Director said in the last moments, questions included. */
      const hearsItself = () =>
        short
          ? call.recall.spoken.length > 0 && isEchoOf(audible, rawText)
          : VoiceDirectorRecall.heardItself(call.recall, rawText, true, now);
      const waits = call.pending !== null || call.recall.pendingForget !== null;
      const refusal = live && call.dictation === null ? splitRefusal(rawText) : null;
      /** The Director's words through the microphone, unless they came too late to be that. */
      const echoes = () =>
        (call.recall.spoken.length === 0 || maySound(call.recall.spoken, from, now)) &&
        (isEchoOf(audible, rawText) || hearsItself());
      const inRoom =
        (live?.spoken?.to === undefined && call.recall.spoken.length === 0) ||
        maySound(call.recall.spoken, live?.spoken?.to, now);
      // The same order from a person is not a yes, so what waits for one is asked again. With the
      // name it is a whole order of its own, which only a dropout leaves in doubt.
      if (
        offer &&
        live &&
        tapped === undefined &&
        !accepted &&
        (isAddressed(rawText) ? offer.afterDropout : !inRoom) &&
        VoiceCallBack.saysOrderAgain(offer, rawText)
      ) {
        cutShort(call.recall.spoken, now);
        recordTurn(call, rawText, offer.ask, { aside: true });
        call.offer = offer;
        return reply({ handled: true, suggestions: [], speech: offer.ask });
      }
      // An offer says an order aloud. That order coming back before the sound of it is gone was not
      // given by anyone, so the offer goes on waiting for its yes. A device that does not know when
      // the words were said is not trusted to have heard a person.
      if (
        offer &&
        live &&
        tapped === undefined &&
        !accepted &&
        ((heardTurn.kind === "request" &&
          !isAddressed(rawText) &&
          inRoom &&
          isEchoOf(offer.ask, rawText)) ||
          // With the question around it, it is that sound however late it comes.
          VoiceCallBack.asksOfferItself(offer, rawText))
      ) {
        call.offer = offer;
        call.cutOff = cutOff;
        return reply({ handled: true, suggestions: [], echo: true });
      }
      // On an open call the person is talking to the Director, so they always get a reply. Without
      // the name, or a yes to something offered, a reply is all they get.
      const said =
        live !== undefined &&
        tapped === undefined &&
        heardTurn.kind === "ignore" &&
        refusal === null &&
        isSaidToDirector(rawText, apps) &&
        // A question that waits keeps waiting while its own words come back, however late.
        !(waits && !soundsAgreed(rawText) && hearsItself()) &&
        // "Why is that?" about words nobody heard in full was probably asked of someone else.
        !(
          call.replyCut &&
          now - call.heardUntil >= FOLLOW_UP_MS &&
          isFollowUpQuestion(rawText) &&
          leansOnReply(rawText)
        ) &&
        !echoes();
      const agrees = said && soundsAgreed(rawText);
      if (live && said) {
        const waiting = call.recall.pendingForget;
        if (agrees && !call.pending && waiting) {
          cutShort(call.recall.spoken, now);
          waiting.unheard = false;
          recordTurn(call, rawText, waiting.readBack);
          return reply({
            handled: true,
            tool: "forget_notes",
            speech: waiting.readBack,
            ...(waiting.unspoken ? { unspoken: waiting.unspoken } : {}),
            pending: true,
          });
        }
        const forDirector = offer?.ask === WAS_THAT_FOR_ME && saysItWasForDirector(rawText);
        if ((agrees || forDirector) && !call.pending && offer) {
          cutShort(call.recall.spoken, now);
          // A yes over the offer, or a "Great", may be to something else, so it is asked again.
          if (cutOff || !(forDirector || acceptsOffer(rawText))) {
            recordTurn(call, rawText, offer.ask);
            call.offer = offer;
            return reply({ handled: true, suggestions: [], speech: offer.ask });
          }
          // Anyone in the room may say a bare "yes", and has not heard what it would be to. Only a
          // question may be answered on it. Anything else is said back first.
          if (
            offer.ask === WAS_THAT_FOR_ME &&
            !forDirector &&
            !isAddressed(rawText) &&
            !onlyAsks(offer.order)
          ) {
            const ask = askToDo(offer.order);
            recordTurn(call, rawText, ask ?? TOO_MUCH, { aside: true });
            if (ask !== null) call.offer = { ask, order: offer.order };
            return reply({ handled: true, suggestions: [], speech: ask ?? TOO_MUCH });
          }
          call.askedForMe = false;
          return yield* utterance(call, offer.order, now, undefined, live, undefined, true);
        }
        if (!agrees && call.pending) {
          call.pending = null;
          call.offeredOpenId = null;
          // Nobody should have to guess whether the change is off, so that comes first.
          const { tell, live: after } = opening(call, live, () => LEFT);
          const before = call.lastSpoken;
          const answered = yield* utterance(call, rawText, now, undefined, after);
          if (!answered.speech) return answered;
          yield* tell;
          startSpokenWith(call, LEFT, answered.speech, before);
          return { ...answered, speech: `${LEFT} ${answered.speech}` };
        }
        if (asksBusiness) {
          cutShort(call.recall.spoken, now);
          // The question may hold a business fact itself, so no model gets to see it.
          const order = asOrder(rawText);
          const speech = isFollowUpQuestion(rawText) ? READ_IT_OUT : DO_IT_NOW;
          recordTurn(call, "", speech);
          call.offer = order === null ? null : { ask: speech, order };
          return reply({ handled: true, suggestions: [], speech });
        }
      }
      const followUp = said && !call.pending;
      const turn = followUp
        ? ({ kind: "request", text: rawText.trim() } as const)
        : call.pending && (agrees || (unheard && heardTurn.kind === "confirmation"))
          ? ({ kind: "request", text: "Repeat that" } as const)
          : heardTurn;
      // The microphone also hears the Director read things out, and that is never the owner's word.
      // A tap on the waiting question's own button did not come through the microphone.
      const ownVoice =
        guarding &&
        !readOnScreen &&
        !followUp &&
        !agrees &&
        !accepted &&
        call.dictation === null &&
        turn.kind !== "ignore" &&
        (turn.kind !== "confirmation" || receivedToken !== undefined) &&
        VoiceDirectorRecall.heardItself(
          call.recall,
          rawText,
          heardTurn.kind === "confirmation",
          now,
        );
      // The Director's own question, coming back through the microphone, is no answer to it. It
      // still waits, for the same yes, to the same words, for no longer than before.
      const echoedQuestion =
        live !== undefined &&
        waits &&
        !tapped &&
        call.dictation === null &&
        heardTurn.kind !== "confirmation" &&
        !isAddressed(rawText) &&
        !agrees &&
        !takesBack(rawText, (call.pending ?? call.recall.pendingForget)?.readBack ?? "") &&
        hearsItself();
      // Asking for a streamed turn stops whatever the last one was still playing.
      if (live) cutShort(call.recall.spoken, now);
      if (echoedQuestion) {
        call.cutOff = cutOff;
        return reply({ handled: true, suggestions: [], pending: true, echo: true });
      }
      if (ownVoice) {
        call.pending = null;
        call.recall.pendingForget = null;
        call.offeredOpenId = null;
        return reply({ handled: true, suggestions: [], tool: null, speech: OWN_VOICE });
      }
      const aboutVoice = call.dictation === null ? asksAboutOwnVoice(rawText) : null;
      if (aboutVoice && Option.isSome(lockOpt) && !hearsItself()) {
        call.pending = null;
        call.recall.pendingForget = null;
        call.offeredOpenId = null;
        if (call.doubt) {
          const { speech } = VoiceCallBack.readBackAgain(rawText, false, call.doubt);
          recordTurn(call, rawText, speech);
          return reply({ handled: true, suggestions: [], speech });
        }
        yield* aboutVoice === "forget"
          ? lockOpt.value.change({ action: "delete" })
          : lockOpt.value.learnAgain;
        const speech = aboutVoice === "forget" ? VOICE_FORGOTTEN : VOICE_LEARNING;
        recordTurn(call, rawText, speech);
        return reply({ handled: true, suggestions: [], speech });
      }
      if (refusal && live && (refusal.rest || turn.kind === "ignore")) {
        const offered = call.offeredOpenId !== null || offer !== null;
        call.pending = null;
        call.recall.pendingForget = null;
        call.offeredOpenId = null;
        if (refusal.rest) {
          // What follows is heard as if it had been said alone. It can only ask, never confirm.
          const rest =
            isAddressed(rawText) && !isYes(refusal.rest) && !isDirectedConfirmation(refusal.rest)
              ? `Director, ${refusal.rest}`
              : refusal.rest;
          if (!waits) return yield* utterance(call, rest, now, undefined, live);
          // Nobody should have to guess whether the change is off, so that comes first.
          const { tell, live: after } = opening(call, live, () => DROPPED);
          const before = call.lastSpoken;
          const answered = yield* utterance(call, rest, now, undefined, after);
          if (answered.speech) {
            yield* tell;
            startSpokenWith(call, DROPPED, answered.speech, before);
            return { ...answered, speech: `${DROPPED} ${answered.speech}` };
          }
          if (after.said()) return answered;
        }
        const speech = waits
          ? DROPPED
          : offered || isAddressed(rawText) || (isSaidToDirector(rawText, apps) && !echoes())
            ? "Okay."
            : "";
        if (!speech) return reply({ handled: true, suggestions: [], ignored: true });
        recordTurn(call, rawText, speech);
        return reply({ handled: true, suggestions: [], speech });
      }
      if (
        turn.kind === "ignore" ||
        turn.kind === "literal" ||
        (turn.kind === "confirmation" &&
          (forgetToken === undefined || receivedToken !== forgetToken) &&
          (!call.pending || receivedToken !== call.pending.token))
      ) {
        call.pending = null;
        call.recall.pendingForget = null;
        call.offeredOpenId = null;
        if (turn.kind === "literal") call.dictation = turn.mode;
        const itself = live !== undefined && hearsItself();
        if (live && echoes()) call.offer = offer;
        // Not sure is no reason to say nothing. It asks once: talk in the room is not to be met with
        // the same question again and again.
        const order =
          live && tapped === undefined && turn.kind === "ignore" && !waits && !call.askedForMe
            ? asOrder(rawText)
            : null;
        if (order !== null && mayBeForDirector(rawText, apps) && !itself && !echoes()) {
          call.askedForMe = true;
          // Words that may have been for someone else are not kept in the conversation.
          recordTurn(call, "", WAS_THAT_FOR_ME);
          call.offer = { ask: WAS_THAT_FOR_ME, order };
          return reply({ handled: true, suggestions: [], speech: WAS_THAT_FOR_ME });
        }
        // Its name was said, so it answers: to the name alone, or to a yes that belongs to nothing.
        // It says its own name too, and "yes" sounds like "is", so once its voice has stopped only
        // the last words of the reply can be it.
        const at = from ?? now;
        const ownName = () =>
          mayEcho(call.recall.spoken, at) &&
          isEchoOf(
            mayEcho(call.recall.spoken, at, 0) ? audible : lastWords(call.lastSent),
            rawText,
          );
        if (
          live &&
          tapped === undefined &&
          turn.kind === "ignore" &&
          isAddressed(rawText) &&
          !ownName()
        ) {
          const speech = waits
            ? DROPPED
            : clean(rawText).endsWith("director")
              ? LISTENING
              : DO_WHAT;
          recordTurn(call, rawText, speech);
          return reply({ handled: true, suggestions: [], speech });
        }
        const nothingWaited =
          stale || (live !== undefined && turn.kind === "confirmation" && !waits && !itself);
        return reply({
          handled: true,
          suggestions: [],
          ...(nothingWaited ? { speech: NOTHING_WAITS } : {}),
          ...(live && turn.kind === "ignore" && !itself ? { ignored: true } : {}),
          ...(!nothingWaited && turn.kind !== "literal" && (itself || (live && echoes()))
            ? { echo: true }
            : {}),
          tool: turn.kind === "literal" ? "literal_dictation" : null,
        });
      }
      call.heard++;
      // Only an answer may show that words nobody addressed to the Director were heard at all, and
      // words that will meet with silence get no phrase that leads up to nothing.
      if (live && (isAddressed(rawText) || !(followUp || call.toldOutage))) yield* live.expectReply;
      // These reads only depend on the authenticated call. Join them before
      // interpreting speech so confirmations still use the current board.
      const { board, agentsList, currentSettings, liveProviders, agentApprovals } =
        yield* Effect.all(
          {
            board: store.board.pipe(Effect.mapError(storage)),
            agentsList: roster,
            currentSettings: settings.getSettings.pipe(Effect.orElseSucceed(() => null)),
            liveProviders: Option.isSome(providersOpt)
              ? providersOpt.value.getProviders.pipe(Effect.orElseSucceed(() => []))
              : Effect.succeed([]),
            agentApprovals: listApprovals,
          },
          { concurrency: 4 },
        );
      const sttVocab = buildVoiceSttVocabulary({
        settings: currentSettings,
        providers: liveProviders,
        agentNames: agentsList.map((entry) => entry.name),
        appNames: connected,
        otherNames: own.spoken,
        projectNames: own.projects,
        threadTitles: own.threads,
      });
      const text = correctVoiceTranscript(turn.text, sttVocab);
      const names = new Map(agentsList.map((agent) => [agent.id, agent.name]));
      const allPendingApprovals = collectPendingApprovals(board, names, agentApprovals);
      const agenda = buildDirectorAgenda(board, names, agentApprovals, now, call.topicId);
      const directorAgent =
        board.directorAgentId === null
          ? null
          : yield* agents.read(board.directorAgentId).pipe(Effect.option);
      const directorThreadId =
        directorAgent?._tag === "Some" ? (directorAgent.value.primaryThreadId ?? null) : null;

      const openAgenda = agenda.filter((entry) => entry.kind !== "stopped");
      const focusedId = call.focus.current;
      const leftAgenda =
        focusedId &&
        call.presentedIds.includes(focusedId) &&
        !openAgenda.some((entry) => entry.id === focusedId);
      const referencedItemId =
        call.focus.choices.length || leftAgenda
          ? null
          : (board.items.find((item) => item.id === focusedId)?.id ?? null);
      const offeredOpen = call.offeredOpenId !== null && call.offeredOpenId === call.focus.current;
      call.offeredOpenId = null;
      const triageIndex = openAgenda.findIndex((entry) => entry.id === call.focus.current);
      const currentTriage =
        call.triaging && triageIndex >= 0
          ? { index: triageIndex + 1, total: openAgenda.length, item: openAgenda[triageIndex]! }
          : null;

      const justTalked = now - call.heardUntil < FOLLOW_UP_MS;
      call.overheard =
        live !== undefined &&
        tapped === undefined &&
        currentTriage === null &&
        !isAddressed(rawText)
          ? {
              itemId: justTalked ? referencedItemId : null,
              agentId: justTalked ? call.lastReferencedAgentId : null,
              offer: null,
            }
          : null;

      /** An offer the Director worded itself, and not a question it repeats from the board. */
      const isOwnOffer = (speech: string) => {
        const offered = offerIn(speech);
        return offered !== null && !clean(boardFacts(board)).includes(clean(offered.ask));
      };

      /** What the model settled on, which may cover more of the request than the reply says. */
      let decided = "";
      /** Names the part of a longer request that nothing was done about. */
      const withStepLeft = (res: VoiceDirectorReply): VoiceDirectorReply => {
        const { speech } = res;
        if (!speech || NO_STEP_LEFT.has(res.tool ?? "") || /haven't done/i.test(speech)) return res;
        const proposed = call.pending ? JSON.stringify(call.pending.call) : "";
        const screen = res.screen ? JSON.stringify(res.screen) : "";
        const rest = stepNotDone(text, `${speech} ${decided} ${proposed} ${screen}`);
        if (rest === null) return res;
        if (
          res.tool === "conversational_answer" &&
          (ASKS_FOR_MORE.test(rest) || isOwnOffer(speech))
        )
          return res;
        // How to confirm stays the last thing heard. An answer may be playing already, so there it
        // can only be added to the end.
        return {
          ...res,
          speech: speech.endsWith(CONFIRM_PROMPT)
            ? `${notDoneYet(rest)} ${speech}`
            : `${speech} ${notDoneYet(rest)}`,
        };
      };
      const finish = (
        answered: VoiceDirectorReply,
        llmSuggestions?: ReadonlyArray<string>,
        withheld: string | null = null,
      ): VoiceDirectorReply => {
        const res = withStepLeft(answered);
        if (res.speech)
          recordTurn(call, text, res.speech, {
            withheld,
            mayOffer:
              res.tool === "conversational_answer" && !res.pending && isOwnOffer(res.speech),
          });
        if (call.overheard?.offer) call.offer = call.overheard.offer;
        const resolvedAgenda = res.agenda ?? [...agenda];
        call.lastOpenAgendaIds = resolvedAgenda
          .filter((entry) => entry.kind !== "stopped")
          .map((entry) => entry.id);
        if (
          call.focus.current &&
          !call.presentedIds.includes(call.focus.current) &&
          call.lastOpenAgendaIds.includes(call.focus.current)
        ) {
          call.presentedIds = call.lastOpenAgendaIds;
        }
        const resolvedTriage =
          res.triage !== undefined
            ? res.triage
            : currentTriage?.item.id === call.focus.current
              ? currentTriage
              : null;
        call.triaging = resolvedTriage !== null;
        const resolvedSuggestions =
          res.suggestions && res.suggestions.length > 0
            ? res.suggestions
            : [
                ...directorSuggestions({
                  pending: res.pending,
                  triage: resolvedTriage,
                  agenda: resolvedAgenda,
                  actions: res.actions,
                  llmSuggestions,
                }),
              ];
        return {
          ...res,
          agenda: resolvedAgenda,
          triage: resolvedTriage,
          suggestions: resolvedSuggestions,
        };
      };
      const closePending = () => {
        call.pending = null;
        call.recall.pendingForget = null;
      };
      if (toDraft) call.draftAsk = null;
      if (turn.kind === "request") {
        const filled =
          answersDraft && VoiceDrafts.parseDraft(text) === null
            ? VoiceDrafts.dropsDraft(text)
              ? ("dropped" as const)
              : VoiceDrafts.fillDraft(openDraft.ask, text)
            : null;
        const agentNames = agentsList.map((agent) => agent.name);
        // Without the name it may be talk in the room, which is judged further down as before.
        const asked =
          filled ?? (isAddressed(rawText) ? VoiceDrafts.parseDraft(text, agentNames) : null);
        const sends =
          asked === null && call.pending === null && isAddressed(rawText)
            ? VoiceDrafts.parseBareSend(text)
            : null;
        if ((asked !== null || sends !== null) && neverByVoice(text) !== "secrets") {
          call.businessAsk = null;
          if (asked === "dropped")
            return finish(
              reply({ handled: true, tool: "draft_card", speech: VoiceDrafts.NO_DRAFT_CARD }),
            );
          const drafted = VoiceDrafts.standingDrafts(board.items, call.startedAt).find(
            (item) => Date.parse(item.createdAt) >= call.startedAt,
          );
          if (sends !== null && sends.who === null && drafted) {
            focusOn(call.focus, drafted.id);
            return finish(
              reply({
                handled: true,
                tool: "draft_card",
                speech: `${VoiceDrafts.NEVER_SENDS} ${VoiceDrafts.cardStands(drafted)}`,
                actions: [{ kind: "open_item", itemId: drafted.id, label: "Open the Draft Card" }],
              }),
            );
          }
          closePending();
          const director2 = currentSettings?.director2;
          return finish(
            yield* putDraftCard(
              call,
              callId,
              asked ?? VoiceDrafts.sendAsDraft(sends!.who),
              board,
              director2 === undefined
                ? VoiceDrafts.SETTINGS_UNREAD
                : director2.enabled && !director2.shadow
                  ? null
                  : VoiceDrafts.DRAFTS_OFF,
              now,
            ),
          );
        }
      }
      // The month's figures, client proposals and the calendar are read out in fixed sentences. No
      // model sees them. Something waiting for a yes keeps waiting, neither confirmed nor dropped.
      const titles = board.items.map((item) => item.title);
      const businessHeard =
        businessOn && turn.kind !== "confirmation"
          ? businessAskIn(call, text, now, businessFacts)
          : null;
      // A reminder can name a day and a meeting, and an entry is something an app may be able to add.
      const forReminders =
        businessHeard !== null &&
        turn.kind === "request" &&
        Option.isSome(remindersOpt) &&
        (asksToRemind(text, now, timeZone) ||
          remindersOpt.value.answers(reminderTurn(text, titles)));
      const forCalendarApp =
        businessHeard?.kind === "calendar_change" &&
        turn.kind === "request" &&
        ownCalendar(text) &&
        Option.isSome(appsOpt) &&
        (yield* appsOpt.value.wants({ text, stage: "first" }));
      const mayAskApps = call.appAnswered || isAddressed(rawText);
      const knownHere = {
        names: [
          ...apps,
          ...agentsList.map(({ name }) => name),
          ...own.projects,
          ...(own.owner === null ? [] : [own.owner]),
        ],
        titles: [...titles, ...own.threads],
      };
      // "Has Ada Park paid?" is about one client, which these figures never have. An app that looks
      // people up is asked first, and what would have been said here stays for when it has nothing.
      const behindApp =
        businessHeard !== null &&
        !forReminders &&
        turn.kind === "request" &&
        !followUp &&
        mayAskApps &&
        Option.isSome(appsOpt) &&
        (businessHeard.kind === "limits" ||
          (businessHeard.kind === "calendar" &&
            VoiceBusinessFacts.calendarAskAbout(
              nameAskedAbout(text) ?? "",
              businessFacts,
              now,
              zoneOf(timeZone),
            ) === null)) &&
        (yield* appsOpt.value.wants({ text, stage: "named", known: knownHere }))
          ? businessHeard
          : null;
      const businessAsk =
        forReminders || forCalendarApp || behindApp !== null ? null : businessHeard;
      call.businessAsk = businessAsk;
      const tellBusiness = (
        ask: NonNullable<typeof businessAsk>,
        facts: Parameters<typeof VoiceBusinessFacts.businessAnswer>[1],
      ) => {
        const speech = VoiceBusinessFacts.businessAnswer(ask, facts, now, zoneOf(timeZone));
        call.missed = VoiceBusinessFacts.businessMissing(ask, facts, now, zoneOf(timeZone));
        const { pendingForget } = call.recall;
        VoiceDirectorRecall.answeredElsewhere(call.recall, speech, now);
        call.recall.pendingForget = pendingForget;
        call.businessAnswered = true;
        const waiting = call.pending !== null || pendingForget !== null;
        const answered = finish(
          reply({ handled: true, tool: "business_facts", speech, pending: waiting }),
          undefined,
          WITHHELD,
        );
        VoiceDirectorRecall.answeredAside(call.recall);
        return answered;
      };
      if (businessAsk) return tellBusiness(businessAsk, businessFacts);
      const sum = turn.kind === "request" ? answerSum(text) : null;
      if (sum !== null) {
        const waiting = call.pending !== null || call.recall.pendingForget !== null;
        return finish(reply({ handled: true, tool: "arithmetic", speech: sum, pending: waiting }));
      }
      if (turn.kind !== "confirmation" && ASKS_RESULTS.test(clean(text))) {
        const { results, more } = yield* takeResults(call, RESULTS_AT_ONCE);
        if (results.length > 0) {
          const speech = [...results.map(({ sentence }) => sentence), moreResultsSentence(more)]
            .filter(Boolean)
            .join(" ");
          yield* tellsResults(call, results, speech, now);
          const waiting = call.pending !== null || call.recall.pendingForget !== null;
          return finish(reply({ handled: true, tool: "call_results", speech, pending: waiting }));
        }
      }
      const readBackAgain = (doubt: VoiceCallBack.Doubt) => {
        const { speech, offer: again } = VoiceCallBack.readBackAgain(
          text,
          live !== undefined,
          doubt,
        );
        const asked = finish(reply({ handled: true, speech }));
        call.offer = again;
        return asked;
      };
      if (call.doubt && VoiceDirectorRecall.asksToRemember(text, now))
        return readBackAgain(call.doubt);
      // Notes, pages, threads and the calendar are answered here and end the turn. Any other
      // words, orders and approvals included, take the path below as if this were not here.
      const askRecall = (
        words: string,
        elsewhere?: { readonly question: string; readonly time: VoiceDirectorRecall.SearchTime },
      ) =>
        recall
          .handle({
            recall: call.recall,
            history: call.history,
            text: words,
            addressed: isAddressed(rawText),
            now,
            board,
            confirmation: turn.kind === "confirmation" ? receivedToken : undefined,
            boardChangePending: call.pending !== null,
            describe: (title) => itemDetail(board, title, names, now),
            elsewhere,
          })
          .pipe(
            Effect.map((recalled) => {
              if (!recalled) return null;
              call.pending = null;
              const { missed = false, ...answered } = recalled;
              call.missed = missed;
              return finish(reply({ handled: true, ...answered }));
            }),
          );
      const blocked = neverByVoice(text);
      /** A question about notes outlives an answer to something nobody asked the Director. */
      const forgetWaits = () =>
        call.recall.pendingForget !== null && !call.recall.pendingForget.unheard;
      /** The person moved on during the lookup: remember only what they were told. */
      const abandoned = (withheld: string | null = null) => {
        recordTurn(call, text, live?.said() ?? "", { aside: followUp, withheld });
        return reply({ handled: true, suggestions: [], pending: forgetWaits() });
      };
      const modelInput = () => ({
        utterance: text,
        owner: own.owner,
        board,
        agents: agentsList,
        approvals: agentApprovals,
        history: call.history as VoiceDirectorLlm.VoiceDirectorLlmInput["history"],
        lastReferencedItemId: referencedItemId,
        lastReferencedAgentId: call.lastReferencedAgentId,
        pendingReadBack: null,
        now,
        timeZone,
        directorThreadId,
        agenda,
        projects: [],
      });
      const tellReminders = (answered: VoiceDirectorReminders.ReminderReply) =>
        Effect.gen(function* () {
          closePending();
          call.privateTurn = true;
          const { speech, confirm: ids, did } = answered;
          speaks(call.recall.spoken, speech, now, "read");
          if (ids) {
            call.pending = {
              token: yield* crypto.randomUUIDv4.pipe(Effect.orDie),
              call: { tool: "cancel_reminders", ids },
              readBack: speech,
              heardAtReadBack: call.heard,
              expiresAt: now + CONFIRM_TTL_MS,
            };
            return finish(
              reply({ handled: true, tool: "cancel_reminders", speech, pending: true }),
            );
          }
          call.missed = failedAs(speech) !== null;
          const tool = did ? "reminder" : call.missed ? "clarify" : "reminder_answer";
          return finish(reply({ handled: true, tool, speech }));
        });
      /** Nothing is looked up or kept on words that may have been for somebody else. */
      const notMeantYet = () => {
        call.privateTurn = true;
        return finish(
          call.overheard
            ? askIfMeant(call.overheard, text)
            : reply({ handled: true, tool: "clarify", speech: NOT_TOLD }),
        );
      };
      if (Option.isSome(remindersOpt) && turn.kind === "request") {
        const asked = reminderTurn(text, titles);
        const sets = asksToRemind(text, now, timeZone) && !remindersOpt.value.answers(asked);
        // "Add a reminder feature to the portal" is work for the board.
        const boards = sets && !REMINDS_ME.test(text) && forBoard(text, titles);
        if (sets && !boards && !isAddressed(rawText)) return notMeantYet();
        const answered = boards || followUp ? null : yield* remindersOpt.value.handle(asked);
        if (answered) return yield* tellReminders(answered);
      }

      /** Said when an app had nothing and nobody else had an answer either. */
      let inApps: VoiceDirectorReply | null = null;
      const tellPrivately = (answer: VoiceDirectorReply) => {
        call.privateTurn = true;
        VoiceDirectorRecall.answeredElsewhere(call.recall, answer.speech, now);
        const answered = finish(answer, undefined, WITHHELD_APP);
        VoiceDirectorRecall.answeredAside(call.recall);
        return answered;
      };
      const tellFromApp = (speech: string) =>
        tellPrivately(reply({ handled: true, tool: "app_answer", speech }));
      /** Says again what waits. The title of a calendar entry is no more for the log than before. */
      const tellWaiting = (pending: PendingCall, answer: VoiceDirectorReply) =>
        pending.call.tool === "app_entry" ? tellPrivately(answer) : finish(answer);
      /**
       * What an app wrote, put into a sentence by the Director's own model. It gets the words as
       * notes and can only answer with them, and the app is named before any of it is heard.
       */
      const foundIn = (appName: string) => `Here's what I found in ${appName}.`;
      const putInWords = (appName: string, notes: string) =>
        Effect.gen(function* () {
          if (Option.isNone(llmOpt) || !llmOpt.value.recollect) return null;
          const lead = foundIn(appName);
          const started = live && opening(call, live, () => lead);
          const wording = llmOpt.value.recollect(
            { ...modelInput(), history: recall.plainHistory(call.history), notes },
            (sentence) => (started ? sayGuarded(call, sentence, started.live) : Effect.void),
            withoutChanges,
          );
          const worded = yield* live
            ? Effect.raceFirst(wording, live.gone.pipe(Effect.as(null)))
            : wording;
          return worded !== null && typeof worded === "object" ? `${lead} ${worded.speech}` : null;
        });
      /** Ends the turn with what an app gave. Null when the turn goes on without it. */
      const tellApp = (
        found: VoiceDirectorApps.AppAnswer | null,
        /** The same look-up for another question, so what it says as it stands may not answer it. */
        asksOn = false,
      ) =>
        Effect.gen(function* () {
          // Whoever left in the middle was told some of it at most.
          if (live?.isGone()) return abandoned();
          if (found === null) return null;
          // Who was asked about is no more for the log when nothing was found.
          call.privateTurn = true;
          if (found.kind === "nothing") {
            const next = found.reason === "slow" ? TRY_AGAIN : NO_FURTHER;
            inApps = reply({
              handled: true,
              tool: "clarify",
              speech: found.reason ? `${found.speech} ${next}` : found.speech,
            });
            return null;
          }
          // A question that was acknowledged gets an answer, never something to confirm.
          if (found.kind === "read_back" && live?.acknowledged() && !addsToCalendar(text))
            return null;
          closePending();
          switch (found.kind) {
            case "result": {
              call.questions++;
              call.appAnswered = true;
              call.appAsk = { ...found.ask, at: now };
              if (found.speech !== null && !asksOn) return tellFromApp(found.speech);
              const speech =
                (yield* putInWords(found.appName, found.notes)) ??
                (found.speech === null
                  ? found.start === undefined
                    ? null
                    : `${foundIn(found.appName)} ${found.start} There's more in ${found.appName}.`
                  : `${foundIn(found.appName)} ${found.speech.replace(`${found.appName} says: `, "")}`);
              if (live?.isGone()) {
                VoiceDirectorRecall.answeredElsewhere(call.recall, live.said(), now);
                return abandoned(WITHHELD_APP);
              }
              if (speech !== null) return tellFromApp(speech);
              call.missed = true;
              return finish(
                reply({
                  handled: true,
                  tool: "clarify",
                  speech: `${foundIn(found.appName)} I couldn't put it into words, though. ${NO_FURTHER}`,
                }),
              );
            }
            case "proposal":
              return finish(
                call.overheard
                  ? askIfMeant(call.overheard, text)
                  : yield* toScreen(call, text, found.speech, "connected_app", found.detail),
              );
            case "read_back":
              call.missed = failedAs(found.speech) !== null;
              call.appAsk = null;
              call.pending = {
                token: found.token,
                call: { tool: "app_entry" },
                readBack: found.speech,
                heardAtReadBack: call.heard,
                expiresAt: found.expiresAt,
              };
              return tellPrivately(
                reply({ handled: true, tool: "app_entry", speech: found.speech, pending: true }),
              );
            case "done":
              call.done.push(ENTRY_ADDED);
              return finish(reply({ handled: true, tool: "app_entry", speech: found.speech }));
            case "question":
              return finish(reply({ handled: true, tool: "clarify", speech: found.speech }));
            case "failed":
              call.missed = true;
              return finish(
                reply({
                  handled: true,
                  tool: "clarify",
                  speech: `${found.speech} ${found.reason === "slow" ? TRY_AGAIN : NO_FURTHER}`,
                }),
              );
          }
        });
      const waitForApp = (
        asked: Effect.Effect<VoiceDirectorApps.AppAnswer | null>,
        onlyLooks: boolean,
      ) => {
        const heard = live ? Effect.raceFirst(asked, live.gone.pipe(Effect.as(null))) : asked;
        // An entry on its way to an app is not stopped, so what became of it can still be told.
        return withoutBoard(callId, onlyLooks ? withinTurn(heard, () => APP_TOO_SLOW) : heard);
      };
      const declines = isNo(text) && !(call.pending === null && isCorrection(text));
      let askedByName = false;
      const askApps = (stage: "first" | "named" | "last") =>
        Effect.gen(function* () {
          if (Option.isNone(appsOpt) || turn.kind !== "request") return null;
          if (declines || isYes(text) || (blocked && isRequest(text))) return null;
          // Before anything is picked or asked, so words from the room never leave this machine.
          if (followUp || !mayAskApps) {
            if (followUp && stage === "last") return null;
            return (yield* appsOpt.value.wants({
              text,
              stage,
              known: { ...knownHere, onlySure: true },
            }))
              ? notMeantYet()
              : null;
          }
          // The same name in the same app would find the same nothing.
          if (stage === "last" && askedByName) return null;
          const asked = appsOpt.value.answer({
            callId,
            text,
            heard: call.heard,
            now,
            timeZone,
            localText: Option.getOrUndefined(llmOpt)?.localText,
            stage,
            known: knownHere,
          });
          const found = yield* waitForApp(asked, true);
          askedByName = stage === "named" && found !== null;
          // What the app has on somebody is more than what was asked about them.
          return yield* tellApp(found, stage === "named");
        });
      /** "Is she paid?" right after somebody was looked up: the same look-up, read for that. */
      const askAppAgain = Effect.gen(function* () {
        const { appAsk } = call;
        if (Option.isNone(appsOpt) || turn.kind !== "request" || appAsk === null) return null;
        const words = clean(text);
        if (
          !mayAskApps ||
          call.pending ||
          call.recall.pendingForget ||
          call.lastSpoken?.text !== WITHHELD_APP ||
          now - Math.max(appAsk.at, call.heardUntil) >= FOLLOW_UP_MS ||
          blocked ||
          (isRequest(text) && !ASKS_ON_WITH.test(words)) ||
          forBoard(text, titles) ||
          !(isFollowUpQuestion(text) || ASKS_ON_WITH.test(words)) ||
          !ASKS_ON.test(words) ||
          ASKS_THE_CLOCK.test(words) ||
          contentWords(words).length > MAX_ASKS_ON_WORDS
        )
          return null;
        return yield* tellApp(yield* waitForApp(appsOpt.value.again(appAsk), true), true);
      });
      // The board is what this call is for, so a change to it is never taken for an app's. Only the
      // person's own calendar is something no board has.
      const leavesBoardAlone =
        ownCalendar(text) ||
        asksIfTheyHave(text) ||
        (parseChangeIntent(text, live !== undefined, titles) === null &&
          parseSpokenApprovalIntent(text) === null);
      const asksAboutPending =
        call.pending !== null && (CLARIFY_PENDING_PATTERN.test(text.trim()) || leansOnReply(text));
      if (leavesBoardAlone && !asksAboutPending) {
        const answered = (yield* askApps("first")) ?? (yield* askAppAgain);
        if (answered) return answered;
      }

      if (recallOn && !followUp) {
        const recalled = yield* askRecall(text);
        if (recalled) return recalled;
      }
      if (leavesBoardAlone && !asksAboutPending && nameAskedAbout(text) !== null) {
        const answered = yield* askApps("named");
        if (answered) return answered;
      }
      if (behindApp !== null) {
        call.businessAsk = behindApp;
        return tellBusiness(behindApp, businessFacts);
      }
      type OtherSource = (
        topic: string,
        time: VoiceDirectorRecall.SearchTime,
      ) => Effect.Effect<VoiceDirectorReply | null>;
      const inCalendar: OtherSource = (topic, time) =>
        Effect.gen(function* () {
          // As for any question about the calendar, somebody in the room needs the name first.
          if (!businessOn || !mayAskBusiness || Option.isNone(businessOpt)) return null;
          const read = yield* VoiceDirectorRecall.searchWithin(time, businessOpt.value.read);
          if (Option.isNone(read)) return null;
          const ask = VoiceBusinessFacts.calendarAskAbout(topic, read.value, now, zoneOf(timeZone));
          if (!ask) return null;
          call.businessAsk = ask;
          return tellBusiness(ask, read.value);
        });
      const inWriting: ReadonlyArray<OtherSource> = [
        (topic, time) =>
          recallOn
            ? askRecall(`Look up ${topic} in the knowledge base`, { question: text, time })
            : Effect.succeed(null),
        (topic, time) =>
          recallOn
            ? askRecall(`What's in the ${topic} thread?`, { question: text, time })
            : Effect.succeed(null),
      ];
      /**
       * Where else to look for something the board does not have, in this order. Each one gives a
       * finished reply or null, and the first reply wins. Connected apps are asked by `askApps`,
       * because they need the whole sentence and more time than these have together.
       */
      const otherSources: ReadonlyArray<OtherSource> = [inCalendar, ...inWriting];
      /** All of it together has one limit. What is given up on stops, so the model is free again. */
      const lookElsewhere = (topic: string, sources = otherSources) => {
        const time = { leftMs: SEARCH_MS };
        const search = Effect.gen(function* () {
          for (const source of sources) {
            const found = yield* source(topic, time);
            if (found) return found;
          }
          return null;
        }).pipe(Effect.timeoutOption(ELSEWHERE_TIMEOUT), Effect.map(Option.getOrNull), (looking) =>
          withinTurn(looking, () => null),
        );
        return (live ? Effect.raceFirst(search, live.gone.pipe(Effect.as(null))) : search).pipe(
          Effect.tap((found) =>
            Effect.sync(() => {
              if (found) return;
              // "Tell me more" must not go on about a page nobody heard of.
              call.recall.lastSource = null;
              call.recall.fromNotes = null;
            }),
          ),
        );
      };
      const clarify = () => {
        call.missed = true;
        return finish(
          reply({
            handled: true,
            tool: "clarify",
            speech:
              "I can walk through what's open, open a sign-in or visual preview on your screen, check any item, or pause, retry, cancel, approve, or add work — or open the Director thread for deeper work.",
          }),
        );
      };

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
              if (change.agentId && !names.has(change.agentId))
                return reply({
                  handled: true,
                  speech: "I couldn't find that agent. Who should take it?",
                });
              const laneAgentId = change.agentId ?? null;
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
        decided = JSON.stringify(decision);
        const id =
          decision.kind === "open_screen"
            ? (decision.screenAction.itemId ?? decision.referencedItemId)
            : decision.referencedItemId;
        if (decision.kind !== "execute" && id) {
          if (
            agenda.some((entry) => entry.id === id) ||
            board.items.some((entry) => entry.id === id)
          )
            focusOn(call.focus, id);
          else {
            call.focus.current = null;
            call.focus.choices = [];
          }
        }
        if (
          decision.referencedAgentId &&
          agentsList.some((entry) => entry.id === decision.referencedAgentId)
        ) {
          call.lastReferencedAgentId = decision.referencedAgentId;
        }
      };

      const handleExecuteFromLlm = (
        decision: Extract<VoiceDirectorLlm.VoiceDirectorLlmDecision, { readonly kind: "execute" }>,
      ) => {
        const action = decision.execution;
        if (action.action === "answer_item" || action.action === "delegate_item") {
          const item = board.items.find((entry) => entry.id === action.itemId);
          const askWhich = () =>
            Effect.succeed(
              reply({
                handled: true,
                tool: "clarify_focus",
                speech: "Which open decision should we review first?",
              }),
            );
          if (!item || item.state !== "needs_owner") return askWhich();
          const note = action.note?.trim();
          const target = { itemId: item.id, title: item.title, ...(note ? { note } : {}) };
          const change: ChangeCall =
            action.action === "delegate_item"
              ? { tool: "delegate_item", ...target }
              : { tool: "answer_escalation", decision: action.decision, ...target };
          const stop = screenForChange(change, board);
          if (stop || item.questionKind === "allow")
            return toScreen(
              call,
              text,
              "That decision needs your review on screen.",
              "hard_stop",
              stop ?? item.title,
            );
          if (note && note.length > 300)
            return toScreen(
              call,
              text,
              "That answer is too long to read back safely. Please review it on screen.",
              "long_answer",
              note,
            );
          // Keep the existing direct route only for an explicit, uniquely named delegation
          // or a choice repeated from the live confirmation question. Read inferred answers back.
          const spoken = clean(text);
          const subject = /^(?:you decide|decide on|make the call on) (?:the )?(.+)$/.exec(
            spoken,
          )?.[1];
          const matches = subject
            ? board.items.filter(
                (entry) =>
                  entry.state === "needs_owner" &&
                  (" " + clean(entry.title) + " ").includes(" " + subject + " "),
              )
            : [];
          const named =
            action.action === "delegate_item" && matches.length === 1 && matches[0]?.id === item.id;
          if (!named && item.id !== referencedItemId) return askWhich();
          if (
            action.action === "answer_item" &&
            action.decision === "approve" &&
            item.questionKind !== "confirm_done"
          )
            return Effect.succeed(
              reply({
                handled: true,
                speech: 'This needs a retry. Say "retry that one" to run it again.',
              }),
            );
          const choice = /^(?:go with|choose|pick|use) (.+)$/.exec(spoken)?.[1];
          const explicitChoice =
            action.action === "answer_item" &&
            action.decision === "approve" &&
            choice &&
            clean(item.question ?? "") === "confirm " + choice &&
            clean(note ?? "").replace(/^(?:use|choose|pick|go with) /, "") === choice;
          if (!named && !explicitChoice)
            return proposeChangeCall(call, change, text, board, agentsList, now);
        }
        return executeVoiceDirectorAutonomousAction(
          {
            store,
            agents,
            settings,
            crypto,
            providersOpt,
            projectsOpt,
            managedFoldersOpt,
            threadLaunchOpt,
            threadManagementOpt,
          },
          {
            board,
            agentsList,
            approvals: agentApprovals,
            utteranceText: text,
            directorThreadId,
            speech: decision.speech,
            makeReply: reply,
            toScreen: (utteranceText, speech, why, detail, actions) =>
              toScreen(call, utteranceText, speech, why, detail, actions),
            onDone: (summary) => {
              call.done.push(summary);
            },
            onStarted: ({ sentAtMs, ...work }) =>
              track({ ...work, callId: call.recall.callId, askedAtMs: sentAtMs ?? now }),
            onTrackRef: (ref) => {
              if (ref.itemId) {
                focusOn(call.focus, ref.itemId);
              }
              if (ref.agentId) {
                call.lastReferencedAgentId = ref.agentId;
              }
            },
          },
          // A named delegation authorizes deciding the item, without model-added instructions.
          action.action === "delegate_item" ? { ...action, note: null } : action,
        );
      };

      /** Why a question nobody asked by name has no answer. Null when the model failed. */
      const unmet: { why: "needs_tools" | "not_for_me" | null } = { why: null };
      const noteUnmet = (why: "needs_tools" | "not_for_me") => {
        unmet.why = why;
      };
      let failedWhy: VoiceDirectorLlm.LlmFailure | null = null;
      const noteFailed = (why: VoiceDirectorLlm.LlmFailure) => {
        failedWhy = why;
      };
      /** Read through a function, because a callback sets it. */
      const whyNot = () => (failedWhy === null ? null : WHY_NOT[failedWhy]);
      const tooSlow = () => failedWhy === "slow";
      /**
       * The model is out, this call was told so, and nobody said the Director's name. Telling it
       * again after every line in the room helps nobody.
       */
      const alreadyTold = () =>
        live !== undefined &&
        tapped === undefined &&
        !isAddressed(rawText) &&
        call.toldOutage &&
        LASTS.has(failedWhy);
      const noteTold = () => {
        if (LASTS.has(failedWhy)) call.toldOutage = true;
      };
      const askLlm = (pendingReadBack: string | null, answerOnly = false) =>
        askPrompts(pendingReadBack, answerOnly).pipe(
          // Each prompt has its own limit. All that one turn asks gets no more than this.
          Effect.timeoutOption(VoiceDirectorLlm.TURN_TIMEOUT),
          // It decides and changes nothing, so it can stop at any point.
          (asking) => withinTurn(asking, () => Option.none()),
          Effect.map((settled): VoiceDirectorLlm.VoiceDirectorLlmDecision | null => {
            if (Option.isNone(settled)) {
              const speech = live?.said();
              if (speech) return { kind: "answer", speech };
              noteFailed("slow");
              return null;
            }
            if (settled.value !== null) {
              // An earlier prompt that failed is no reason for anything now.
              failedWhy = null;
              call.toldOutage = false;
            }
            return settled.value;
          }),
        );
      const askPrompts = (pendingReadBack: string | null, answerOnly: boolean) =>
        Effect.gen(function* () {
          failedWhy = null;
          if (Option.isNone(llmOpt)) {
            noteFailed("not_set_up");
            return null;
          }
          const llm = llmOpt.value;
          const respond: typeof llm.respond = (plain) => llm.respond(plain, noteFailed);
          const projectsList = Option.isSome(projectsOpt)
            ? yield* projectsOpt.value.listShells().pipe(
                Effect.map((shells) =>
                  shells.map((shell) => ({ id: shell.id, name: shell.title })),
                ),
                Effect.orElseSucceed(() => []),
              )
            : [];
          const request: VoiceDirectorLlm.VoiceDirectorLlmInput = {
            ...modelInput(),
            pendingReadBack,
            projects: projectsList,
            ...(businessOn ? { withoutBusiness: true } : {}),
          };
          if (!live)
            return yield* recallOn
              ? recall.respond(call.recall, request, respond)
              : respond(request);
          const converse = llm.converse;
          // With a read-back outstanding nothing is said before the whole decision is known.
          const askPlain: typeof respond =
            pendingReadBack === null && converse
              ? (plain) =>
                  converse(plain, (sentence) => sayGuarded(call, sentence, live), {
                    answerOnly,
                    unmet: noteUnmet,
                    failed: noteFailed,
                  })
              : respond;
          const recollect = llm.recollect;
          const talks = pendingReadBack === null && converse;
          const lookup =
            // What nobody asked the Director may be answered from the notes only when that answer can
            // be nothing else.
            recallOn && (!followUp || (talks && recollect))
              ? recall.respond(call.recall, request, respond, {
                  askPlain,
                  askTools: talks
                    ? (plain) =>
                        converse(plain, (sentence) => sayGuarded(call, sentence, live), {
                          answerOnly,
                          tools: true,
                          unmet: noteUnmet,
                          failed: noteFailed,
                        })
                    : undefined,
                  recollect:
                    talks && recollect
                      ? (noted, keep) =>
                          recollect(noted, (sentence) => sayGuarded(call, sentence, live), keep, {
                            answerOnly,
                          }).pipe(
                            Effect.tap((found) =>
                              Effect.sync(() => {
                                if (found === "aside") noteUnmet("not_for_me");
                              }),
                            ),
                          )
                      : undefined,
                })
              : askPlain({ ...request, history: recall.plainHistory(call.history) }).pipe(
                  Effect.tap((decision) =>
                    decision && "speech" in decision && decision.speech
                      ? guard(call, decision.speech)
                      : Effect.void,
                  ),
                );
          const onlyAnswers =
            pendingReadBack === null &&
            !answerOnly &&
            PLAIN_QUESTION.test(text) &&
            (!isRequest(text) || asksToBeTold(text)) &&
            !neverByVoice(text);
          const decision = yield* Effect.raceFirst(lookup, live.gone.pipe(Effect.as(null)));
          // A question that was acknowledged gets an answer, never something to confirm.
          return onlyAnswers && live.acknowledged() && decision?.kind !== "answer"
            ? null
            : decision;
        });
      if (followUp) {
        const decision = yield* askLlm(null, true);
        if (live?.isGone()) return abandoned();
        // It was never asked as a request, so an answer is all it can lead to. What needs more is
        // offered, and only a yes to that offer runs it.
        if (decision?.kind !== "answer") {
          if (live?.said()) return abandoned();
          if (unmet.why === "not_for_me" && isAddressed(rawText)) {
            const speech = clean(rawText).endsWith("director") ? LISTENING : DO_WHAT;
            recordTurn(call, text, speech, { aside: true });
            return reply({ handled: true, suggestions: [], speech, pending: forgetWaits() });
          }
          const order = asOrder(rawText);
          const lost = decision === null && unmet.why === null;
          if (unmet.why === "not_for_me" || (lost && alreadyTold()))
            return reply({
              handled: true,
              suggestions: [],
              pending: forgetWaits(),
              ignored: true,
            });
          const ask = lost || order === null ? null : askToDo(order);
          if (lost) noteTold();
          const speech = lost ? (whyNot() ?? LOST) : order === null ? DO_WHAT : (ask ?? TOO_MUCH);
          recordTurn(call, text, speech, { aside: true });
          if (ask !== null && order !== null)
            call.offer = { ask, order, afterDropout: call.doubt !== null };
          return reply({ handled: true, suggestions: [], speech, pending: forgetWaits() });
        }
        // What the Director is looking at stays as it was for the next real request.
        recordTurn(call, text, decision.speech, {
          aside: true,
          mayOffer: isOwnOffer(decision.speech),
        });
        call.questions++;
        return reply({
          handled: true,
          tool: "conversational_answer",
          speech: decision.speech,
          pending: forgetWaits(),
          agenda: [...agenda],
          triage: currentTriage,
          suggestions: [
            ...directorSuggestions({
              pending: forgetWaits(),
              triage: currentTriage,
              agenda,
              actions: [],
              llmSuggestions: decision.suggestions,
            }),
          ],
        });
      }

      // A request to resume the conversation must never replay an abandoned instruction.
      if (/^(?:where were we|where did we leave off)$/.test(clean(text))) {
        call.pending = null;
        const last = call.done.at(-1);
        return finish(
          reply({
            handled: true,
            tool: "call_recap",
            speech: last
              ? `Here’s the last update. ${last}`
              : "I haven't made any changes on this call. What would you like to do?",
          }),
        );
      }
      const triageNav = parseTriageCommand(askedAsMe(text, own.owner), call.triaging);
      const acceptOpen = offeredOpen && !call.pending && (live ? acceptsOffer(text) : isYes(text));
      // Look up navigation against the order the caller heard, even during a read-back.
      const focusResult =
        (call.triaging && triageNav) || (call.pending && CLARIFY_PENDING_PATTERN.test(text.trim()))
          ? null
          : resolveCallFocus(
              acceptOpen ? "Open that" : text,
              agenda,
              call.focus,
              call.presentedIds,
              board,
              names,
            );
      // 1. Only a directed response can authorize the exact outstanding read-back.
      if (call.pending !== null) {
        const pending = call.pending;
        if (turn.kind === "confirmation" && receivedToken !== undefined) {
          call.pending = null;
          const outcome = confirm(pending, receivedToken, call.heard, now);
          if (outcome === "expired")
            return finish(
              reply({
                handled: true,
                speech: "That has timed out. Say the request again if you still want it.",
              }),
            );
          if (outcome !== "confirmed")
            return tellWaiting(pending, reply({ handled: true, speech: pending.readBack }));
          const change = pending.call;
          if (change.tool === "app_entry") {
            if (Option.isNone(appsOpt)) return clarify();
            const send = appsOpt.value.runConfirmed({
              callId,
              heard: call.heard,
              now,
              token: receivedToken,
            });
            const sent = yield* waitForApp(send, false);
            // Whoever left is still owed what became of it. It is being sent all the same.
            const owe = (answer: VoiceDirectorApps.AppAnswer) =>
              Effect.sync(() => {
                if (answer.kind === "done") call.done.push(ENTRY_ADDED);
                if (answer.speech !== null)
                  call.owed = [
                    ...call.owed,
                    answer.speech.replace(
                      VoiceDirectorApps.SAME_ENTRY_AGAIN,
                      "Ask for it again if you still want it.",
                    ),
                  ];
              });
            if (sent === null) yield* send.pipe(Effect.flatMap(owe), Effect.forkIn(scope));
            else if (live?.isGone()) yield* owe(sent);
            if (sent === null || live?.isGone()) return abandoned();
            return (yield* tellApp(sent)) ?? clarify();
          }
          if (change.tool === "cancel_reminders") {
            if (Option.isNone(remindersOpt)) return clarify();
            const cancelled = yield* remindersOpt.value.cancelConfirmed(change.ids);
            if (cancelled.did) call.done.push("Cancelled reminders.");
            return yield* tellReminders(cancelled);
          }
          const target =
            "itemId" in change ? board.items.find((item) => item.id === change.itemId) : null;
          const agentId =
            "agentId" in change
              ? change.agentId
              : change.tool === "dispatch_item"
                ? change.laneAgentId
                : null;
          if (
            ("itemId" in change && (!target || target.revision !== pending.itemRevision)) ||
            (agentId &&
              (!names.has(agentId) ||
                readBack(change, agentsList) !== pending.readBack ||
                ("agentName" in change && names.get(agentId) !== change.agentName)))
          ) {
            return finish(
              reply({
                handled: true,
                speech:
                  "That changed since I read it back. I haven't acted. Please review it again.",
              }),
            );
          }
          const question = screenForChange(change, board);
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
          // Checked before the read-back too, but the item may have changed since.
          if (startsJobs(change, target)) {
            return finish(
              yield* toScreen(
                call,
                text,
                "I can't guarantee local-only processing for that job. Review it on screen.",
                "local_only",
                pending.readBack,
              ),
            );
          }
          const { initiativeId } = yield* store
            .command(toCommand(change), "voice")
            .pipe(Effect.mapError(storage));
          const speech = doneSpeech(change);
          call.done.push(speech);
          if (change.tool === "add_outcome" && initiativeId)
            yield* track({
              callId: call.recall.callId,
              kind: "outcome",
              initiativeId,
              title: change.title,
              askedAtMs: now,
            });
          if ("itemId" in change) {
            const updated = yield* store.board.pipe(Effect.option);
            const fresh = Option.isSome(updated)
              ? buildDirectorAgenda(updated.value, names, agentApprovals, now, call.topicId)
              : agenda.filter(
                  (entry) => change.tool === "reassign_item" || entry.id !== change.itemId,
                );
            return finish(
              reply({ handled: true, tool: change.tool, speech, agenda: [...fresh], triage: null }),
            );
          }
          return finish(reply({ handled: true, tool: change.tool, speech }));
        }
        if (isNo(text)) {
          call.pending = null;
          return finish(reply({ handled: true, speech: DROPPED }));
        }
        if (now > pending.expiresAt) {
          call.pending = null;
        } else if (CLARIFY_PENDING_PATTERN.test(text.trim())) {
          return tellWaiting(
            pending,
            reply({
              handled: true,
              tool: "confirm_clarify",
              speech: describePendingClarification(pending, board, names),
              pending: true,
              // It names the whole change too, only in other words than the first time.
              pendingToken: pending.token,
            }),
          );
        } else {
          // Explicit new deterministic command/query drops the stale pending confirmation
          // (so e.g. "pause everything" -> "what's blocked?" -> "yes" never executes the old pause).
          const isExplicitNewIntent =
            (blocked && isRequest(text)) ||
            focusResult !== null ||
            triageNav !== null ||
            parseSpokenApprovalIntent(text) !== null ||
            parseReadIntent(text) !== null ||
            parseChangeIntent(text, false, titles) !== null ||
            ownCalendar(text);
          // An unrelated turn breaks the link between a read-back and a later confirmation.
          // Only a clarification can keep the original proposal, never extend its deadline.
          call.pending = null;
          if (!isExplicitNewIntent) {
            const fromApp = leansOnReply(text) ? null : yield* askApps("last");
            if (fromApp) return fromApp;
            const llmDecision = yield* askLlm(
              pending.call.tool === "app_entry" ? ENTRY_WAITS : pending.readBack,
            );
            if (live?.isGone()) return abandoned();
            if (llmDecision) {
              applyLlmReferences(llmDecision);
              if (llmDecision.kind === "answer") {
                const settles = llmDecision.clarifiesPending === true;
                // Only words about the change itself keep it waiting, whatever the model made of them.
                const clarifies =
                  settles &&
                  (leansOnReply(text) ||
                    overlap(contentWords(text), pending.readBack.replace(CONFIRM_PROMPT, "")) > 0);
                if (clarifies) call.pending = pending;
                call.questions++;
                const tell = (answer: VoiceDirectorReply) =>
                  clarifies ? tellWaiting(pending, answer) : finish(answer);
                return tell(
                  reply({
                    handled: true,
                    tool: "conversational_answer",
                    speech: clarifies
                      ? `${llmDecision.speech} ${pending.readBack}`
                      : settles
                        ? `${LEFT} ${llmDecision.speech}`
                        : llmDecision.speech,
                    pending: clarifies,
                  }),
                );
              }
              if (llmDecision.kind === "open_screen") {
                return finish(
                  reply({
                    handled: true,
                    tool: "open_screen_action",
                    speech: llmDecision.speech,
                    actions: [
                      withSharedBrowser(
                        llmDecision.screenAction,
                        yield* sharedBrowserEnabled,
                        directorThreadId,
                      ),
                    ],
                  }),
                );
              }
              if (llmDecision.kind === "execute") {
                if (call.doubt) return readBackAgain(call.doubt);
                return finish(yield* handleExecuteFromLlm(llmDecision));
              }
              return finish(yield* handleProposedFromLlm(llmDecision.change));
            }
            return finish(
              reply({
                handled: true,
                speech: [
                  whyNot(),
                  pending.call.tool === "app_entry" || pending.call.tool === "cancel_reminders"
                    ? "I left that alone. Ask for it again if you still want it."
                    : "I left the board unchanged. Ask for the change again if you still want it.",
                ]
                  .filter(Boolean)
                  .join(" "),
              }),
            );
          }
        }
      }

      if (focusResult) {
        const { focused, ...result } = focusResult;
        call.questions++;
        if (!focused && !call.focus.choices.length) call.focus.current = null;
        return finish(reply({ handled: true, ...result, triage: null }));
      }
      if (offeredOpen && isNo(text))
        return finish(reply({ handled: true, speech: "Okay, I'll leave it closed." }));

      if (isNo(text) && !isCorrection(text) && triageNav !== "stop") {
        // On a natural call "stop" is what people say to end an answer, and quiet is the reply.
        if (!isExplicitStop(text) || (live && clean(text) === "stop"))
          return live && clean(text) !== "stop" && isAddressed(rawText)
            ? finish(reply({ handled: true, speech: "Okay." }))
            : reply({ handled: true });
        return finish(
          reply({
            handled: true,
            speech:
              "No change was waiting for confirmation. To stop running work, say cancel and its name.",
          }),
        );
      }
      // Never pass an unmatched response to an opening offer on to the model.
      if (isYes(text))
        return live && isAddressed(rawText)
          ? finish(reply({ handled: true, speech: DO_WHAT }))
          : reply({ handled: true });

      // 2. Spoken approvals (targeted matching + per-item safety + AgentApprovals visibility).
      const approvalIntent = parseSpokenApprovalIntent(text);
      if (approvalIntent !== null) {
        if (approvalIntent.action === "list") {
          call.questions++;
          if (allPendingApprovals.length === 1) {
            const only = allPendingApprovals[0]!;
            focusOn(call.focus, only.requestId);
          } else {
            call.focus.current = null;
            call.focus.choices = allPendingApprovals.slice(0, 3).map((entry) => entry.requestId);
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
          const matched =
            approvalIntent.query === null
              ? !leftAgenda &&
                !call.focus.choices.length &&
                allPendingApprovals.find((req) => req.requestId === call.focus.current)
              : matchPendingApproval(allPendingApprovals, approvalIntent.query);
          if (matched) {
            focusOn(call.focus, matched.requestId);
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
          } else if (approvalIntent.query === null) {
            if (call.focus.current && !call.focus.choices.length)
              return finish(
                reply({
                  handled: true,
                  tool: "clarify_focus",
                  speech: "That item isn't waiting for approval. Which open decision do you mean?",
                }),
              );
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
              call.focus.choices = partial.slice(0, 4).map((entry) => entry.requestId);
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

      // 2.4. Guided 1-of-N triage walkthrough ("start triage", "walk me through what's open", "next", "skip", "previous", "finish triage").
      if (triageNav !== null) {
        call.questions++;
        if (triageNav === "stop") {
          call.triaging = false;
          return finish(
            reply({
              handled: true,
              tool: "triage_stop",
              speech: "Okay, stepping out of triage. What else would you like to check or start?",
              triage: null,
            }),
          );
        }
        let targetIndex = 0;
        if (triageNav === "start") {
          call.presentedIds = openAgenda.map((entry) => entry.id);
        } else {
          const previous = call.presentedIds;
          const index = previous.indexOf(call.focus.current ?? "");
          const candidates =
            triageNav === "next"
              ? previous.slice(index + 1)
              : previous.slice(0, index).toReversed();
          const adjacent = candidates.find((id) => openAgenda.some((entry) => entry.id === id));
          targetIndex = adjacent
            ? openAgenda.findIndex((entry) => entry.id === adjacent)
            : triageNav === "next"
              ? openAgenda.length
              : Math.max(0, triageIndex);
        }
        const step = buildTriageStep({ board, agenda, targetIndex });
        if (step.triage) focusOn(call.focus, step.triage.item.id);
        return finish(
          reply({
            handled: true,
            tool: step.tool,
            speech: step.speech,
            actions: [...step.actions],
            agenda: [...agenda],
            triage: step.triage,
          }),
        );
      }

      // 2.5. Fast-path screen-driving actions (open sign-in, visual preview, thread, walkthrough).
      const screenOpen = parseScreenOpenIntent({
        text,
        board,
        approvals: agentApprovals,
        agenda,
        lastReferencedItemId: referencedItemId,
        directorThreadId,
        sharedBrowserEnabled: yield* sharedBrowserEnabled,
      });
      const read = parseReadIntent(text);
      if (screenOpen !== null && !(screenOpen.tool === "clarify_focus" && read)) {
        const action = screenOpen.actions[0];
        const target =
          screenOpen.referencedItemId ??
          action?.requestId ??
          agenda.find(
            (entry) => action?.providerId && entry.action.providerId === action.providerId,
          )?.id;
        if (target) focusOn(call.focus, target);
        // Looking at the browser is not a change of subject.
        else if (!action?.computerId) {
          call.focus.current = null;
          call.focus.choices = [];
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
      /** Asked about by name, and nowhere to be found. Said only when the model has no answer. */
      let nowhere: VoiceDirectorReply | null = null;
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
          let readActions: ReadonlyArray<VoiceDirectorScreenAction> | undefined;
          if (read.tool === "item_detail" || read.tool === "whats_blocked") {
            const found =
              read.tool === "item_detail"
                ? findItems(board, read.query)
                : board.items.filter((item) => item.state === "needs_owner");
            if (found.length === 1) {
              focusOn(call.focus, found[0]!.id);
              readActions = actionsForItem(found[0]!, agentApprovals);
            } else {
              call.focus.current = null;
              call.focus.choices = found.slice(0, 4).map((entry) => entry.id);
              call.missed = read.tool === "item_detail" && found.length === 0;
              if (found.length)
                readActions = found
                  .slice(0, 4)
                  .map((item) => actionsForItem(item, agentApprovals)[0]!);
              else if (read.tool === "whats_blocked")
                readActions = agenda.slice(0, 4).map((entry) => entry.action);
            }
          }
          const answered = reply({
            handled: true,
            tool: read.tool,
            speech: runReadTool(read, board, names, now, agentsList),
            ...(readActions && readActions.length > 0 ? { actions: [...readActions] } : {}),
          });
          if (read.tool !== "item_detail" || !call.missed) {
            call.questions++;
            return finish(answered);
          }
          const elsewhere = yield* lookElsewhere(read.query);
          if (live?.isGone()) return abandoned();
          if (elsewhere || blocked) {
            call.questions++;
            return elsewhere ?? finish(answered);
          }
          nowhere = answered;
          call.missed = false;
        }
      }

      // 4. Hard-stop safety check before deterministic changes or LLM fallback.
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
      const whole = parseChangeIntent(text, live !== undefined, titles);
      const step = laterStep(text);
      // New work keeps all of its words, and so does a title that has an "and" in it.
      const firstOnly =
        step !== null &&
        whole?.tool !== "dispatch_item" &&
        !board.items.some((item) => clean(item.title).includes(`and ${clean(step.rest)}`));
      const change = firstOnly ? parseChangeIntent(step.first, live !== undefined, titles) : whole;
      if (change !== null) {
        const resolved = resolveChange(change, text, board, agentsList, {
          lastReferencedItemId: referencedItemId,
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

      if (change === null) {
        const answered = yield* askApps("last");
        if (answered) return answered;
      }

      const shown = nowhere || step ? null : SHOWS.exec(clean(text))?.[1];
      if (shown) {
        // Words to show something ask for a screen, so nothing is read out from a page or a thread
        // before the model had its say. An entry in the calendar has no screen of its own.
        const elsewhere = yield* lookElsewhere(shown, [inCalendar]);
        if (live?.isGone()) return abandoned();
        if (elsewhere) {
          call.questions++;
          return elsewhere;
        }
      }

      // 6. Hybrid Conversational LLM Fallback (grounded in live board + call history).
      const llmDecision = yield* askLlm(null);
      if (live?.isGone()) return abandoned();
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
            llmDecision.suggestions,
          );
        }
        if (llmDecision.kind === "open_screen") {
          call.questions++;
          return finish(
            reply({
              handled: true,
              tool: "open_screen_action",
              speech: llmDecision.speech,
              actions: [
                withSharedBrowser(
                  llmDecision.screenAction,
                  yield* sharedBrowserEnabled,
                  directorThreadId,
                ),
              ],
            }),
            llmDecision.suggestions,
          );
        }
        if (llmDecision.kind === "execute") {
          if (call.doubt) return readBackAgain(call.doubt);
          return finish(yield* handleExecuteFromLlm(llmDecision));
        }
        return finish(yield* handleProposedFromLlm(llmDecision.change));
      }

      if (shown && !live?.said() && !tooSlow()) {
        const elsewhere = yield* lookElsewhere(shown, inWriting);
        if (live?.isGone()) return abandoned();
        if (elsewhere) {
          call.questions++;
          return elsewhere;
        }
      }

      // Offline/no-LLM conversational fallbacks so natural replies never hit a robotic feature catalog.
      const normalizedSocial = clean(text);
      if (
        /^(?:thanks|thank you|appreciate it|god bless|god bless you|bless you|awesome|great|cool|nice|sounds good|got it|all good|okay|ok|alright|good job)$/.test(
          normalizedSocial,
        )
      ) {
        return finish(
          reply({
            handled: true,
            tool: "conversational_answer",
            speech: "You're welcome. What would you like to check or handle next?",
          }),
        );
      }
      if (/^(?:hey|hi|hello|yo|are you there|can you hear me|director)$/.test(normalizedSocial)) {
        return finish(
          reply({
            handled: true,
            tool: "conversational_answer",
            speech: "I'm right here and listening. What would you like to check or do?",
          }),
        );
      }

      const told = alreadyTold();
      const why = told ? null : whyNot();
      call.missed = true;
      noteTold();
      const nobody = nowhere ?? inApps;
      if (told && !nobody)
        return reply({ handled: true, suggestions: [], pending: forgetWaits(), ignored: true });
      if (nobody) {
        call.questions++;
        const last = why ? { ...nobody, speech: `${nobody.speech} ${why}` } : nobody;
        // What an app had to say about it can be in its own words.
        return nowhere ? finish(last) : tellPrivately(last);
      }
      const opens = OPENS.test(clean(text));
      if (why && !opens) return finish(reply({ handled: true, tool: "clarify", speech: why }));
      if (opens)
        return finish(
          reply({
            handled: true,
            tool: "clarify_focus",
            speech: `I couldn't match that to an open item. ${why ?? "What name should I look for?"}`,
            actions: [],
          }),
        );
      return clarify();
    });

  /** In the background, so neither hanging up nor another call's turn waits for the disk. */
  const saveQuality = (
    callId: string,
    call: CallState,
    endedAt: number,
    closed: VoiceCallQuality.CallRecord["closed"],
  ) => {
    if (Option.isNone(qualityOpt)) return Effect.void;
    closing.add(call);
    return qualityOpt.value.close(callId).pipe(
      Effect.andThen(recall.enabled),
      Effect.flatMap((keepWords) =>
        qualityOpt.value.save(() =>
          VoiceCallQuality.finishTally(call.tally, {
            callId,
            startedAt: call.startedAt,
            endedAt,
            closed,
            keepWords,
          }),
        ),
      ),
      Effect.ensuring(Effect.sync(() => closing.delete(call))),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  };

  const end = (callId: string, call: CallState, now: number) =>
    Effect.gen(function* () {
      calls.delete(callId);
      ended.add(callId);
      // First, because the log entry below can fail.
      yield* saveQuality(callId, call, now, "hang_up");
      yield* settleUnasked(call, now);
      const mins = Math.max(1, Math.round((now - call.startedAt) / 60_000));
      const parts = [`Voice call, about ${mins} minute${mins === 1 ? "" : "s"}.`];
      if (call.questions > 0)
        parts.push(`${call.questions} board question${call.questions === 1 ? "" : "s"}.`);
      parts.push(...call.done);
      if (call.onScreen.length > 0)
        parts.push(`Put on screen: ${call.onScreen.map((text) => `"${text}"`).join(", ")}.`);
      if (call.pending !== null) {
        const { call: waiting, readBack: words } = call.pending;
        parts.push(
          `Not confirmed: ${
            waiting.tool === "app_entry"
              ? "an entry in a private calendar."
              : waiting.tool === "cancel_reminders"
                ? "cancelling reminders."
                : words
          }`,
        );
      }
      if (Option.isSome(appsOpt)) yield* appsOpt.value.end(callId);
      if (Option.isSome(remindersOpt)) yield* remindersOpt.value.end(callId);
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
          transcript: call.transcript,
        },
      });
      yield* recall.flush(call.recall, now);
      return reply({ handled: true });
    });

  /**
   * The answer to words that were never looked at, because the turns before them took all the time
   * there was. One of those may be in the middle of a change, so the call itself is left alone.
   */
  const neverBegan = (input: VoiceDirectorTurn) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      calls
        .get(input.callId)
        ?.lost.push({ text: input.text ?? "", heard: input.heard, until: now });
      return reply({ handled: true, suggestions: [], speech: WHY_NOT.slow });
    });
  /**
   * Takes such words in, once nothing else runs on the call. They may have been the answer to any
   * question that is still open, so none of those can be answered now without being asked again.
   */
  const settleLost = (call: CallState) => {
    for (const { text, heard, until } of call.lost.splice(0)) {
      settleReports(call, heard);
      call.pending = null;
      call.recall.pendingForget = null;
      call.offeredOpenId = null;
      call.offer = null;
      call.half = null;
      recordTurn(call, text, WHY_NOT.slow);
      spokeAt(call, Math.max(call.heardUntil, until));
    }
  };

  const runTurn = Effect.fn("VoiceDirectorTools.runTurn")(
    function* (input: VoiceDirectorTurn, receivedToken: string | undefined, live?: LiveReply) {
      yield* enabled;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (input.action !== "end") yield* recall.callArrived;
      for (const [id, call] of calls)
        // Another turn may be closing the same call, and only one of them should write it up.
        if (now - call.lastSeenAt > CALL_IDLE_MS && calls.delete(id)) {
          yield* recall.flush(call.recall, call.lastSeenAt);
          yield* saveQuality(id, call, call.lastSeenAt, "idle");
          if (Option.isSome(lockOpt)) yield* lockOpt.value.callEnded(id);
        }
      if (Option.isSome(lockOpt)) {
        if (input.action === "start") yield* lockOpt.value.callStarted(input.callId);
        else if (input.action === "end") yield* lockOpt.value.callEnded(input.callId);
        else yield* lockOpt.value.callSeen(input.callId);
      }
      if (input.action === "start") {
        // A call back after a drop knows what was said, and can forget it.
        yield* recall.flushQuiet(
          [...calls.values()].filter((call) => call.recall.callId !== input.callId),
          now,
          0,
        );
      }
      // A restart forgets the call, and the person is still on it.
      const cameBack =
        input.action !== "start" &&
        input.action !== "end" &&
        !calls.has(input.callId) &&
        !ended.has(input.callId);
      if (input.action === "start" || cameBack) {
        if (!calls.has(input.callId)) {
          if (calls.size >= MAX_CALLS)
            return yield* new VoiceConversationError({ reason: "invalid_input" });
          calls.set(input.callId, {
            startedAt: now,
            heard: 0,
            dictation: null,
            transcript: "",
            pending: null,
            questions: 0,
            done: [],
            onScreen: [],
            lastSeenAt: now,
            offeredOpenId: null,
            offer: null,
            askedForMe: false,
            toldOutage: false,
            overheard: null,
            appAnswered: false,
            appAsk: null,
            privateTurn: false,
            untold: null,
            saying: "",
            lastReferencedAgentId: null,
            triaging: false,
            lastOpenAgendaIds: [],
            presentedIds: [],
            focus: { current: null, previous: null, choices: [] },
            history: [],
            businessAsk: null,
            businessAnswered: false,
            topicId: null,
            results: [],
            resultsUntil: now,
            resultsSpoken: false,
            lastSpoken: null,
            cutOff: false,
            lastSent: "",
            unvoiced: false,
            stoppedAt: null,
            heardUntil: now,
            replyCut: false,
            silent: false,
            mentionedLast: false,
            reports: [],
            owed: cameBack ? [VoiceCallBack.CUT_OFF] : [],
            told: new Set(),
            half: null,
            recall: VoiceDirectorRecall.openRecall(input.callId),
            tally: Option.isSome(qualityOpt)
              ? yield* qualityOpt.value.open(input.callId)
              : VoiceCallQuality.openTally(),
            missed: false,
            lost: [],
            doubt: null,
            draftAsk: null,
          });
        }
      }
      const known = calls.get(input.callId);
      if (known) settleLost(known);
      if (input.action === "start") {
        yield* ownNames;
        const [board, agentsList, agentApprovals] = yield* Effect.all(
          [store.board.pipe(Effect.mapError(storage)), roster, listApprovals],
          { concurrency: 3 },
        );
        const names = new Map(agentsList.map((entry) => [entry.id, entry.name]));
        const director =
          board.directorAgentId === null
            ? null
            : yield* agents.read(board.directorAgentId).pipe(Effect.option);
        const agent = director?._tag === "Some" ? director.value : null;
        const directorName = agent?.profile.name ?? "Director";
        const activeCall = calls.get(input.callId);
        const topicId =
          Option.isSome(workOpt) && (yield* workOpt.value.switchedOn)
            ? (input.topicId ?? null)
            : null;
        const agenda = buildDirectorAgenda(board, names, agentApprovals, now, topicId);
        if (activeCall) {
          yield* settleUnasked(activeCall, now);
          activeCall.topicId = topicId;
        }
        // Opened on something else, the call goes straight there and only counts the results.
        const { results, more } = activeCall
          ? yield* takeResults(activeCall, agenda[0]?.id === topicId ? 0 : RESULTS_AT_ONCE)
          : { results: [], more: 0 };
        const learned = Option.isSome(lockOpt) && (yield* lockOpt.value.takeNews);
        const last = lastCall && now - lastCall.at < LAST_CALL_COUNTS_MS ? lastCall.agenda : null;
        const headlines = newestFirst(agenda, topicId, last);
        const opened = buildCallStartGreeting(
          directorName,
          board,
          headlines,
          topicId,
          { sentences: results.map(({ sentence }) => sentence), more },
          last,
        );
        lastCall = { at: now, agenda: agendaOfCall(agenda) };
        if (activeCall) activeCall.recall.timeZone = input.timeZone ?? activeCall.recall.timeZone;
        const missed =
          activeCall && Option.isSome(remindersOpt)
            ? yield* remindersOpt.value.missed({ now, timeZone: activeCall.recall.timeZone })
            : null;
        const greeting = [learned ? VOICE_LEARNED : null, missed?.speech, opened]
          .filter(Boolean)
          .join(" ");
        if (Option.isSome(appsOpt)) yield* appsOpt.value.warm;
        if (activeCall) {
          activeCall.pending = null;
          activeCall.half = null;
          activeCall.recall.pendingForget = null;
          activeCall.dictation = null;
          activeCall.triaging = false;
          activeCall.focus.current = null;
          activeCall.focus.choices = [];
          activeCall.focus.previous = null;
          activeCall.offeredOpenId = headlines[0]?.id ?? null;
          if (headlines[0]) focusOn(activeCall.focus, headlines[0].id);
          activeCall.lastOpenAgendaIds = agenda
            .filter((entry) => entry.kind !== "stopped")
            .map((entry) => entry.id);
          activeCall.presentedIds = activeCall.lastOpenAgendaIds;
          settleReports(activeCall, undefined);
          recordTurn(activeCall, "", greeting);
          activeCall.untold = missed;
          if (missed) {
            speaks(activeCall.recall.spoken, missed.speech, now, "read");
            // It is told only once, so a greeting nobody heard has to be made up for.
            activeCall.reports = [
              {
                text: missed.speech,
                from: learned ? spokenWords(VOICE_LEARNED).split(" ").length : 0,
              },
            ];
          }
          if (agenda.length === 0 && greeting.endsWith(UPDATE_OFFER))
            activeCall.offer = { ask: UPDATE_OFFER, order: STATUS_ORDER };
          spokeAt(activeCall, now);
          yield* tellsResults(activeCall, results, greeting, now);
        }
        if (Option.isSome(llmOpt) && llmOpt.value.warm) {
          yield* llmOpt.value.warm().pipe(Effect.ignore, Effect.forkDetach);
        }
        const startActions = headlines.slice(0, 3).map((entry) => entry.action);
        const startSuggestions = [
          ...directorSuggestions({
            pending: false,
            triage: null,
            agenda,
            actions: startActions,
          }),
        ];
        return reply({
          handled: true,
          // Results are said word for word; an ordinary greeting may be reworded.
          tool: results.length > 0 || learned || missed ? "call_results" : null,
          speech: greeting,
          actions: startActions,
          agenda: [...agenda],
          suggestions: startSuggestions,
          triage: null,
          directorName,
          directorThreadId: (agent?.primaryThreadId ??
            null) as VoiceDirectorReply["directorThreadId"],
        });
      }
      const call = calls.get(input.callId);
      // A step for a call that has ended changes nothing.
      if (call === undefined) {
        if (input.action !== "end")
          return reply({
            handled: true,
            speech: "I lost track of this call. Please hang up and call again.",
          });
        // Hung up while this server was away. Words still on their way must not open it again.
        ended.add(input.callId);
        return reply({ handled: true });
      }
      call.lastSeenAt = now;
      if (input.action === "end") return yield* end(input.callId, call, now);
      call.recall.timeZone = input.timeZone ?? call.recall.timeZone;
      if (input.action === "check_in") {
        const [board, agentsList, agentApprovals] = yield* Effect.all(
          [store.board.pipe(Effect.mapError(storage)), roster, listApprovals],
          { concurrency: 3 },
        );
        const names = new Map(agentsList.map((entry) => [entry.id, entry.name]));
        const agenda = buildDirectorAgenda(board, names, agentApprovals, now, call.topicId);
        // Everything is new to a call that was just opened again, so none of it is news.
        if (cameBack)
          call.lastOpenAgendaIds = agenda
            .filter((entry) => entry.kind !== "stopped")
            .map((entry) => entry.id);
        const checkIn = buildReturnCheckIn({
          previousOpenIds: call.lastOpenAgendaIds,
          currentAgenda: agenda,
        });
        call.lastOpenAgendaIds = agenda
          .filter((entry) => entry.kind !== "stopped")
          .map((entry) => entry.id);
        const openAgenda = agenda.filter((entry) => entry.kind !== "stopped");
        if (checkIn?.speech) {
          const shown = agenda.find((entry) => entry.action === checkIn.actions[0]);
          call.pending = null;
          call.recall.pendingForget = null;
          call.triaging = false;
          call.offeredOpenId = shown?.id ?? null;
          if (shown) focusOn(call.focus, shown.id);
          call.presentedIds = call.lastOpenAgendaIds;
          settleReports(call, undefined);
          yield* settleUnasked(call, now);
          recordTurn(call, "", checkIn.speech);
          spokeAt(call, now);
        }
        const index = openAgenda.findIndex((entry) => entry.id === call.focus.current);
        const activeTriage =
          call.triaging && index >= 0
            ? { index: index + 1, total: openAgenda.length, item: openAgenda[index]! }
            : null;
        call.triaging = activeTriage !== null;
        return reply({
          handled: true,
          tool: checkIn ? "return_check_in" : "refresh_agenda",
          pending: call.pending !== null || call.recall.pendingForget !== null,
          speech: checkIn?.speech ?? "",
          ...(checkIn && checkIn.actions.length > 0 ? { actions: [...checkIn.actions] } : {}),
          agenda: [...agenda],
          triage: activeTriage,
          suggestions: [
            ...directorSuggestions({
              pending: call.pending !== null || call.recall.pendingForget !== null,
              triage: activeTriage,
              agenda,
              actions: checkIn?.actions,
            }),
          ],
        });
      }
      const sentBefore = input.againAfterMs !== undefined;
      const cutOff = call.owed.includes(VoiceCallBack.CUT_OFF);
      call.doubt = sentBefore || cutOff ? { sentBefore, cutOff } : null;
      if (cutOff && VoiceCallBack.answersEarlier(input)) {
        takeCutOff(call);
        recordTurn(call, input.text ?? "", VoiceCallBack.LOST_QUESTION);
        spokeAt(call, now);
        const speech = VoiceCallBack.LOST_QUESTION;
        return reply({ handled: true, suggestions: [], speech });
      }
      if (live) settleReports(call, input.heard);
      const { untold } = call;
      if (untold && !call.owed.some((text) => text.includes(untold.speech))) {
        call.untold = null;
        if (Option.isSome(remindersOpt)) yield* remindersOpt.value.told(untold.ids);
      }
      yield* settleResults(
        call,
        input.heard ?? (input.unheard || input.continues ? "" : undefined),
      );
      if (input.heard !== undefined) noteHeard(call, input.heard);
      // "Stop" said over a reply asks for quiet and for nothing else, whatever is waiting. That
      // reply was cut off, so its question is read again before anything can approve it.
      if (
        live &&
        input.heard !== undefined &&
        input.tapped === undefined &&
        asksToStop(input.text ?? "")
      ) {
        call.half = null;
        call.silent = true;
        return reply({
          handled: true,
          suggestions: [],
          pending: call.pending !== null || call.recall.pendingForget !== null,
        });
      }
      call.recall.fresh = call.mentionedLast && !call.cutOff;
      // An offer is answered at once or not at all: a "yes" said much later is not about it.
      if (live && now - call.heardUntil >= FOLLOW_UP_MS) {
        call.offeredOpenId = null;
        call.offer = null;
      }
      if (
        live &&
        input.unheard &&
        !call.pending &&
        !call.recall.pendingForget &&
        !call.offeredOpenId &&
        !call.offer
      ) {
        call.half = null;
        const owed = call.owed.join(" ");
        if (owed) {
          recordTurn(call, "", owed);
          spokeAt(call, now);
          call.reports = [{ text: owed, from: 0 }];
          call.owed = [];
        }
        return reply({ handled: true, suggestions: [], speech: owed || NOTHING_WAITS });
      }
      const piece = input.text ?? "";
      const previous = call.half;
      const continues = live && input.tapped === undefined ? input.continues?.trim() : undefined;
      // Only a half this server heard itself: what a client says came before proves nothing.
      const matched = continues && previous?.piece === continues ? previous : null;
      // "I'll remember this" comes so fast that the rest of the sentence is often said over it.
      const over =
        live &&
        !continues &&
        input.tapped === undefined &&
        call.cutOff &&
        previous?.saved &&
        !endsSentence(previous.text)
          ? previous
          : null;
      const pause =
        live?.spoken?.from === undefined || previous?.endedAt === undefined
          ? undefined
          : live.spoken.from - previous.endedAt;
      // `continues` says that the client measured the pause itself. Without either, nobody did.
      const soon = pause === undefined ? matched !== null : pause <= GOES_ON_WITHIN_MS;
      const finishes = (half: FirstHalf) =>
        soon &&
        goesOnFrom(half.text, piece) &&
        !isEchoOf(half.text, piece) &&
        !isEchoOf(call.lastSent, piece) &&
        !VoiceDirectorRecall.heardItself(call.recall, piece, true, now);
      const first = matched ?? (over && finishes(over) ? over : null);
      const both =
        first && call.dictation === null && !first.apart ? joinHalves(first.text, piece) : null;
      const saved =
        both !== null &&
        first?.saved &&
        finishes(first) &&
        VoiceDirectorRecall.asksToRemember(both, now)
          ? first.saved
          : null;
      const joined = saved || !first?.did ? both : null;
      if (first && joined !== null) {
        // Nobody heard a reply to the first half, so no question it asked, or left waiting, counts.
        call.pending = null;
        call.recall.pendingForget = null;
        call.offeredOpenId = null;
        call.offer = null;
        call.cutOff = false;
        call.heardUntil = first.heardUntil;
        call.replyCut = first.replyCut;
        call.history.splice(0, call.history.length, ...first.history);
        call.transcript = first.transcript;
        call.lastSpoken = null;
        if (call.recall.lines.length > first.lines) call.recall.lines.length = first.lines;
        VoiceCallQuality.undoMissed(call.tally, first.missed);
      }
      const half = {
        piece: piece.trim(),
        endedAt: live ? live.spoken?.to : undefined,
        text: joined ?? piece,
        saved: null,
        apart: false,
        heardUntil: call.heardUntil,
        replyCut: call.replyCut,
        history: [...call.history],
        transcript: call.transcript,
        lines: call.recall.lines.length,
        missed: VoiceCallQuality.missedSoFar(call.tally),
      };
      const ran = call.done.length + call.onScreen.length;
      // Until it is known to have only answered, assume that it did something.
      call.half = { ...half, did: true };
      const before = {
        spoken: call.lastSpoken,
        mentioned: call.recall.mentioned,
        waiting: call.pending?.token ?? call.recall.pendingForget?.token,
      };
      call.recall.changed = false;
      call.recall.replaces = saved?.id ?? null;
      call.missed = false;
      call.privateTurn = false;
      const start = live && opening(call, live, () => call.owed.join(" "));
      const recording =
        Option.isSome(lockOpt) && input.tapped === undefined
          ? yield* lockOpt.value.recordingOf(piece)
          : null;
      const own = yield* utterance(
        call,
        joined ?? piece,
        now,
        joined === null ? receivedToken : undefined,
        start?.live,
        input.tapped,
      );
      call.recall.replaces = null;
      // Talk that was not for the Director, or was its own, teaches it nothing.
      if (
        recording &&
        Option.isSome(lockOpt) &&
        own.ignored !== true &&
        own.speech &&
        own.speech !== OWN_VOICE &&
        asksAboutOwnVoice(piece) === null
      )
        yield* lockOpt.value.learnFrom(recording);
      if (call.missed && own.speech)
        // A question about the business can be a business figure itself, and one for an app or a
        // reminder names people, so those are only counted.
        VoiceCallQuality.noteMissed(
          call.tally,
          joined ?? piece,
          call.recall.on && call.businessAsk === null && !call.privateTurn,
        );
      if (!call.recall.on) call.tally.missedQuestions.length = 0;
      // The reply covers the whole sentence, so what its first half did is no news any more.
      if (saved && own.tool === "remember_note")
        call.owed = call.owed.filter((report) => report !== saved.report);
      const did =
        ran !== call.done.length + call.onScreen.length ||
        call.recall.changed ||
        saved !== null ||
        (own.tool !== null &&
          !ONLY_ANSWERS.has(own.tool) &&
          !NOTE_TOOLS.has(own.tool) &&
          !own.pending);
      /** "Director, confirm" was taken up, even if what it confirmed had timed out or changed. */
      const settled =
        receivedToken !== undefined &&
        receivedToken === before.waiting &&
        own.speech !== OWN_VOICE &&
        isDirectedConfirmation(piece) &&
        receivedToken !== (call.pending?.token ?? call.recall.pendingForget?.token);
      const owed = call.owed.join(" ");
      // What the first half did is said at once. Otherwise it waits for the next answer, which
      // hearing its own voice is not.
      const tells =
        owed &&
        (start?.told() ||
          (own.speech !== OWN_VOICE &&
            (own.speech ? start || own.handled : matched?.did && live && !live.isGone())));
      // That the call was cut off is said once, heard or not.
      const news = call.owed.filter((sentence) => sentence !== VoiceCallBack.CUT_OFF).join(" ");
      let decided = own;
      if (tells) {
        if (start) yield* start.tell;
        const { ignored: _, ...answered } = own;
        const speech = own.speech === NOTHING_WAITS ? "" : own.speech;
        decided = { ...answered, speech: `${owed} ${speech}`.trim() };
        startSpokenWith(call, owed, speech, before.spoken);
        call.owed = [];
      }
      // A new question is asked again by itself, or not at all. Only what was done is reported.
      const question = own.pending
        ? (call.pending ?? call.recall.pendingForget)?.readBack
        : undefined;
      const asks = question ? own.speech.indexOf(question) : -1;
      const told = asks < 0 ? own.speech : own.speech.slice(0, asks).trim();
      call.reports = live
        ? [
            ...(tells && news
              ? [
                  {
                    text: news,
                    from: cutOff ? spokenWords(VoiceCallBack.CUT_OFF).split(" ").length : 0,
                  },
                ]
              : []),
            ...(told && (settled || (did && !own.tool?.startsWith("triage_")))
              ? [{ text: told, from: tells ? spokenWords(owed).split(" ").length : 0 }]
              : []),
          ]
        : [];
      const finished =
        live !== undefined && own.ignored === true && !soundsUnfinished(joined ?? piece);
      if (decided.speech || call.lastSpoken !== before.spoken) spokeAt(call, now);
      else call.silent = true;
      // Whoever left in the middle of an answer did not hear all of it.
      if (!decided.speech && !call.silent) call.replyCut = true;
      call.mentionedLast =
        call.recall.mentioned !== before.mentioned && call.recall.mentioned.length > 0;
      const [note] = call.recall.mentioned;
      call.half = {
        ...half,
        did,
        saved:
          own.tool === "remember_note" && call.recall.changed && note
            ? { id: note, report: own.speech }
            : null,
        apart: own.speech === OWN_VOICE || (own.pending && !own.speech) || finished,
      };
      if (finished && decided.ignored) decided = { ...decided, aside: true };
      // Only a reply that holds the whole question may have a button that answers it.
      const waiting = call.pending ?? call.recall.pendingForget;
      const answer =
        waiting && decided.pending && decided.speech.includes(waiting.readBack)
          ? { ...decided, pendingToken: waiting.token }
          : decided;
      if (VoiceDirectorRecall.isLong(call.recall))
        yield* recall.flush(call.recall, now, VoiceDirectorRecall.KEEP_LINES);
      yield* recall.watch;
      return answer;
    },
    (effect, input, _receivedToken, live) => {
      const spoken = VoiceCallQuality.spokenTurn({
        tally: () => calls.get(input.callId)?.tally,
        words: input.text ?? "",
        streamed: live !== undefined,
        failed: failedAs,
        said: () => Boolean(live?.said()),
        gone: () => Boolean(live?.isGone()),
      });
      const inTurn = (work: typeof effect) =>
        Effect.scoped(
          RcMap.get(callLocks, input.callId).pipe(Effect.flatMap((lock) => lock.withPermit(work))),
        );
      if (input.action !== "utterance") return inTurn(effect);
      const answering = (work: typeof effect) =>
        spoken.answering(work).pipe(
          // Inside the lock, so a hang-up that waits for this turn counts it too.
          Effect.tap((answer) =>
            Effect.sync(() => {
              const tally = calls.get(input.callId)?.tally;
              if (!tally) return;
              if (answer.speech || live?.said()) tally.replies++;
              // Clients say what was heard only after an interruption.
              if (input.heard !== undefined && !input.continues) tally.interruptions++;
            }),
          ),
        );
      return spoken.arriving(
        beginWithinTurn(
          (work) => inTurn(withBoard(input.callId, work)),
          answering(effect),
          answering(neverBegan(input)),
        ),
      );
    },
  );

  // Snapshot before waiting for the lock. Speech already queued when a proposal
  // is generated cannot authorize that new proposal.
  const turn = (input: VoiceDirectorTurn, live?: LiveReply) =>
    Effect.suspend(() => {
      const call = calls.get(input.callId);
      return runTurn(input, call?.pending?.token ?? call?.recall.pendingForget?.token, live);
    });

  const noteTime = (callId: string, kind: "firstSound" | "replyStart", ms: number) => {
    const call = calls.get(callId);
    if (call) VoiceCallQuality.noteTime(call.tally, kind, ms);
  };

  const owe = (callId: string, sentence: string) => {
    const call = calls.get(callId);
    if (!call || call.told.has(sentence)) return;
    call.told.add(sentence);
    call.owed = [...call.owed, sentence];
  };

  return VoiceDirectorTools.of({
    turn,
    noteSpoken,
    noteSaying,
    notePlayed,
    interject,
    director,
    noteTime,
    owe,
  });
});

export const layer = Layer.effect(VoiceDirectorTools, make);
