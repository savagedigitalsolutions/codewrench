import type {
  DirectorBoard,
  VoiceDirectorReply,
  VoiceDirectorScreenAction,
} from "@t3tools/contracts";
import { spokenClientQuestion } from "@t3tools/shared/clientQuestions";
import type { MobileDirectorTranscriptLine } from "./mobileDirectorCallContext";
import { directorActionKey } from "./speechChunks";

const walkthrough = "Walk me through what's open";
const openItems = (reply: VoiceDirectorReply) =>
  reply.agenda?.filter((entry) => entry.kind !== "stopped") ?? [];

// Keep account names and board text out of generated commands. Only the greeting is personalized.
export function greetCaller(reply: VoiceDirectorReply, name?: string | null): VoiceDirectorReply {
  if (!reply.handled || reply.pending || reply.screen || !reply.agenda) return reply;
  const first = name?.trim().split(/\s+/)[0];
  const hello =
    first && /^[\p{L}][\p{L}\p{M}'’-]{0,29}$/u.test(first) ? `Hey ${first},` : "Hey there,";
  const items = openItems(reply);
  const top = items[0];
  if (!top) {
    const stopped = reply.agenda.filter((entry) => entry.kind === "stopped");
    return {
      ...reply,
      speech: stopped.length
        ? `${hello} nothing needs your decision, but ${stopped.length === 1 ? "one task has" : stopped.length + " tasks have"} stopped. Want a status update?`
        : `${hello} how can I help you today?`,
      actions: stopped.slice(0, 1).map((entry) => entry.action),
      suggestions: ["What's running?", "What changed?"],
    };
  }
  const count =
    ["zero", "one", "two", "three", "four", "five"][items.length] ?? String(items.length);
  const waiting =
    items.length === 1
      ? "There's one item on your agenda."
      : `You have ${count} items on your agenda.`;
  const lead =
    top.kind === "approval"
      ? "an approval"
      : (top.kind === "externalInbox" ? spokenClientQuestion(top.title) : top.title)
          .replace(/\s+/g, " ")
          .slice(0, 80)
          .trim()
          .replace(/[.!?]+$/, "");
  return {
    ...reply,
    speech:
      hello +
      " how can I help you today? " +
      waiting +
      (top.urgent ? " I'd start with " : " First up, ") +
      (lead || "a decision") +
      (top.urgent ? ". It's marked urgent." : ".") +
      " Want to talk it through?",
    actions: [top.action],
    suggestions: ["Talk me through it", "What's running?", "What changed?"],
  };
}

// Route common conversational replies through existing read-only tools. Preserve the
// user's original words in the transcript and leave every confirmation to the server.
export function directorUtterance(
  text: string,
  previous: VoiceDirectorReply | null,
  greeting: boolean,
) {
  if (!previous || previous.pending || previous.screen) return text;
  const words = text
    .toLowerCase()
    .replace(/’/g, "'")
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(/^(?:hey |okay,? |ok,? )?(?:director,? )?/, "");
  const items = openItems(previous);
  // Keep the server's named or compared item in focus instead of restarting
  // the walkthrough at the top of a different, possibly reordered agenda.
  if (
    previous.tool === "agenda_detail" ||
    previous.tool === "compare_agenda" ||
    previous.tool === "clarify_focus" ||
    previous.tool === "open_screen_action"
  )
    return text;
  if (
    greeting &&
    /^(?:yes|yep|yeah|sure|please|go ahead|absolutely|let's do it)(?:,? please)?$/.test(words)
  ) {
    if (items.length) return walkthrough;
    if (previous.agenda?.length) return "Board status";
  }
  if (
    /^(?:what(?:'s| is) (?:on )?(?:my |our |the )?agenda(?: for)?(?: today)?|what needs (?:to be resolved|my attention)|what (?:should|do) we tackle first|(?:talk|walk) me through (?:it|that|my day|today|the agenda)|start (?:my |the )?briefing)$/.test(
      words,
    )
  ) {
    return walkthrough;
  }
  if (
    previous.triage &&
    /^(?:and )?(?:what else|what(?:'s| is) next|next up|let's move on|go on|skip this one)$/.test(
      words,
    )
  )
    return "Next item";
  return text;
}

export function requestedCard(text: string, previous: VoiceDirectorReply | null) {
  if (!previous || previous.pending || previous.screen) return null;
  if (
    !/^(?:please )?(?:(?:can|could|would) you )?(?:open (?:it|that|this)(?: one)?|show me (?:it|that|this)|(?:pull|bring) (?:it|that|this) up|(?:pull|bring) up (?:it|that|this))(?:,? please)?[.!?]*$/i.test(
      text.trim(),
    )
  )
    return null;
  // Ask the server to resolve live decision references again. UI actions
  // outside the agenda (e.g. opening the current thread) remain local.
  const only = previous.actions?.length === 1 ? previous.actions[0] : null;
  if (
    only &&
    previous.agenda?.some((entry) => directorActionKey(entry.action) === directorActionKey(only))
  )
    return null;
  return only ?? null;
}

export function conversationReply(reply: VoiceDirectorReply): VoiceDirectorReply {
  if (reply.pending || reply.screen || !reply.handled) return reply;
  const step = reply.triage;
  if (step && (reply.tool === "screen_walkthrough" || reply.tool === "triage_step")) {
    const { item, index, total } = step;
    const detail = item.detail.trim();
    const summary = detail && detail !== item.title ? detail : item.title;
    const prompt =
      item.kind === "sign_in"
        ? "You can sign in on screen while we talk."
        : item.kind === "approval"
          ? "Let's review the request on screen before you decide."
          : item.kind === "pr"
            ? "I'd check the changes and test results before merging."
            : item.kind === "externalInbox"
              ? "Let's check the conversation before drafting a reply."
              : summary.endsWith("?")
                ? ""
                : "What would you like to do about it?";
    const topic = index === 1 ? "Let’s look at" : "Next up,";
    const subject = item.kind === "approval" ? "an approval" : item.title;
    const lead =
      summary === item.title || (index === 1 && item.kind === "question" && summary.endsWith("?"))
        ? ""
        : `${topic} ${subject.replace(/[.!?]+$/, "")}. `;
    const evidence = item.kind === "approval" ? "I've put the details on screen." : summary;
    return {
      ...reply,
      speech: `${lead}${evidence}${/[.!?]$/.test(evidence) ? "" : "."} ${prompt}`.trim(),
      actions: [item.action],
      suggestions: ["What do you recommend?", index < total ? "What's next?" : "What's running?"],
    };
  }
  const first = openItems(reply)[0];
  if (first && (reply.tool === "board_status" || reply.tool === "whats_blocked")) {
    return {
      ...reply,
      actions: [first.action],
      suggestions: ["Talk me through it", "What changed?"],
    };
  }
  // Some conversational answers mention a single item without returning its card.
  if (reply.tool === "conversational_answer" && !reply.actions?.length) {
    const matches = reply.agenda?.filter(
      (item) =>
        item.title.trim().length >= 6 &&
        reply.speech.toLowerCase().includes(item.title.trim().toLowerCase()),
    );
    if (matches?.length === 1) return { ...reply, actions: [matches[0]!.action] };
  }
  return reply;
}

export function recapDetails(
  lines: readonly MobileDirectorTranscriptLine[],
  reply: VoiceDirectorReply | null,
) {
  const discussed = new Set<string>();
  const highlights: string[] = [];
  let heardQuestion = false;
  let unconfirmed: string | undefined;
  for (const line of lines) {
    if (line.who === "You") {
      heardQuestion = true;
      continue;
    }
    if (!heardQuestion || line.notice) continue;
    if (line.pending) unconfirmed ??= line.text;
    else unconfirmed = undefined;
    heardQuestion = false;
    for (const action of line.actions ?? []) discussed.add(directorActionKey(action));
    if (line.pending || line.navigation) continue;
    const summary = line.topic ?? line.text;
    if (!highlights.includes(summary)) highlights.push(summary);
  }
  return {
    highlights: highlights.slice(-3),
    unconfirmed: reply?.pending ? unconfirmed : undefined,
    followUps: reply
      ? openItems(reply)
          .filter((item) => discussed.has(directorActionKey(item.action)))
          .slice(0, 3)
          .map((item) => item.title)
      : [],
  };
}

export function decisionTarget(action: VoiceDirectorScreenAction) {
  return action.itemId ?? (action.requestId ? `approval:${action.requestId}` : undefined);
}

// A recommendation is a report from the live board, never a decision or command.
export function decisionBrief(
  text: string,
  reply: VoiceDirectorReply | null,
  board: Pick<DirectorBoard, "items"> | null,
) {
  if (!reply || reply.pending || reply.screen || !board) return null;
  const request =
    /^(?:what (?:do|would) you (?:recommend|suggest)|what(?:'s| is) your recommendation|what (?:did|have) you check(?:ed)?|what(?:'s| is) the evidence)[.!?]*$/i.exec(
      text.trim(),
    );
  const action = reply.actions?.[0];
  if (!request || reply.actions?.length !== 1 || !action?.itemId) return null;
  const item = board.items.find((row) => row.id === action.itemId && row.state === "needs_owner");
  if (!item) return null;
  const recommendation = item.directorRecommendation?.trim();
  const checked = item.directorChecked?.trim();
  if (!recommendation && !checked && !/check|evidence/i.test(text)) return null;
  const speech = [
    recommendation && recommendation.length > 250
      ? "The recommendation is detailed. Let’s read it together on the decision card."
      : recommendation,
    !checked
      ? "I don't have verification notes for this yet."
      : checked.length > 250
        ? "The full verification notes are on the decision card."
        : "Here's what I checked. " + checked,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    ...reply,
    tool: "decision_brief",
    speech,
    actions: [{ ...action, autoOpen: false }],
    suggestions:
      reply.triage && reply.triage.index < reply.triage.total
        ? ["What's next?", "What's running?"]
        : ["What's running?", "What changed?"],
  };
}
