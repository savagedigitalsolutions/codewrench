import {
  isUnfinishedTurnMessageId,
  unfinishedTurnMessageId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";

/**
 * How much of the end of the final reply is read. A turn's closing lines say whether the agent
 * thinks it is done; an earlier "I'll check X" that the reply then answers is not a promise.
 */
const CLOSING_TEXT_CHARS = 500;

/** A run is judged when its turn ends, not when an old run is rewritten much later. */
export const UNFINISHED_TURN_MAX_AGE_MS = 10 * 60 * 1_000;

// The agent hands the next step back to the person: a question, or an explicit request to act.
// A "?" inside a URL or code (`?x=1`, `a?.b`) is not a question.
const WAITS_ON_PERSON =
  /\?(?=[\s"'’”)*_]|$)|\b(?:let me know|tell me|once you|when you|after you|if you(?:['’]d| would) like|if you want|would you like|do you want|should I|your (?:call|decision|approval|answer|go-ahead))\b/iu;

// The agent says work is continuing, or that it is about to do more, after its turn has ended.
const CLAIMS_ONGOING_WORK = [
  /\bunderway\b/iu,
  // "The dev server is running" reports a result; "CI is still running" does not.
  /\b(?:is|are|remains?)\s+(?:still\s+)?(?:in progress|ongoing)\b/iu,
  /\bstill\s+(?:in progress|running|ongoing)\b/iu,
  /\bI(?:['’]ll| will|['’]m going to)\s+(?:now\s+|also\s+|then\s+|next\s+)?(?:continue|keep|send|start|run|finish|check|follow up|resume|proceed|wait|watch|monitor|apply|merge|deploy|retry|re-?run|work|implement|fix|update|post|open|prepare|verify|review|handle|pick up|report back)\b/iu,
  /\bI['’]ve\s+(?:also\s+)?(?:started|begun|kicked off|launched)\b/iu,
  /\bI['’]m\s+(?:now\s+|also\s+|still\s+)?(?:working on|preparing|running|checking|starting|continuing|waiting (?:for|on)|finishing|implementing|fixing|monitoring)\b/iu,
  /\b(?:work|it|this)\s+(?:also\s+)?continues\b/iu,
  /\bcontinues? separately\b/iu,
];

// "No further work underway", "nothing is running": a denial, not a claim.
const DENIES_ONGOING_WORK =
  /\b(?:no|nothing)\b[^.!\n]{0,30}\b(?:underway|in progress|running|ongoing)\b/giu;

/** Whether a reply's closing lines hand the next step back to the person. */
export function waitsOnPerson(reply: string): boolean {
  return WAITS_ON_PERSON.test(reply.trim().slice(-CLOSING_TEXT_CHARS));
}

/** Whether a final reply ends by saying work is still going on, rather than done or handed back. */
export function claimsUnfinishedWork(finalReply: string): boolean {
  const closing = finalReply.trim().slice(-CLOSING_TEXT_CHARS).replace(DENIES_ONGOING_WORK, "");
  if (closing.trim().length === 0 || WAITS_ON_PERSON.test(closing)) return false;
  return CLAIMS_ONGOING_WORK.some((pattern) => pattern.test(closing));
}

/**
 * The prompt of the follow-up run. It names the two honest ways to end a turn, so a reply that was
 * actually finished costs one short answer.
 */
const UNFINISHED_TURN_CONTINUATION_TEXT =
  "Your last reply said work is still under way, but your turn ended and nothing is running that " +
  "will bring you back: no delegated task, background agent or queued message is pending. Continue " +
  "now and finish the work in this turn, waiting for anything you started. If something outside " +
  "your control blocks it, say in one or two lines what is blocking it and who has to act, then " +
  "stop. If the work is already done, say so in one line.";

/**
 * Whether a follow-up already went out since the latest request. A request is any message except
 * the server's own wakes (delegated-task results, background updates) and the follow-ups
 * themselves, so a chain of delegated wakes after one request still gets a single follow-up.
 */
export function followedUpSinceLatestRequest(
  messages: ReadonlyArray<{
    readonly id: string;
    readonly createdAt: number;
    /** Written by the server or a provider to wake the agent, not asked by anyone. */
    readonly isWake: boolean;
  }>,
): boolean {
  let latestRequestAt = Number.NEGATIVE_INFINITY;
  for (const message of messages) {
    if (!message.isWake && !isUnfinishedTurnMessageId(message.id)) {
      latestRequestAt = Math.max(latestRequestAt, message.createdAt);
    }
  }
  return messages.some(
    (message) => isUnfinishedTurnMessageId(message.id) && message.createdAt >= latestRequestAt,
  );
}

/**
 * At most one follow-up per request, never for a run the follow-up itself started,
 * and only while the thread has nothing else that would continue it. The message id names the
 * run, so a follow-up that already exists is never sent again, even across a restart.
 */
export function unfinishedTurnFollowup(input: {
  readonly run: Pick<OrchestrationV2Run, "id" | "status" | "userMessageId">;
  readonly finalReply: string | null;
  /** A later or queued run, background work, a pending request or a snooze will continue it. */
  readonly hasPendingContinuation: boolean;
  /** A follow-up already went out since the latest request (delegated wakes included). */
  readonly alreadyFollowedUp: boolean;
  readonly existingMessageIds: ReadonlySet<string>;
}): { readonly messageId: string; readonly text: string } | null {
  const { run } = input;
  const messageId = unfinishedTurnMessageId(run.id);
  if (
    run.status !== "completed" ||
    input.hasPendingContinuation ||
    input.alreadyFollowedUp ||
    isUnfinishedTurnMessageId(run.userMessageId) ||
    input.existingMessageIds.has(messageId) ||
    input.finalReply === null ||
    !claimsUnfinishedWork(input.finalReply)
  )
    return null;
  return { messageId, text: UNFINISHED_TURN_CONTINUATION_TEXT };
}
