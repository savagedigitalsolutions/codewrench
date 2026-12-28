import type {
  DirectorBoard,
  VoiceDirectorAgendaItem as Entry,
  VoiceDirectorScreenAction,
} from "@t3tools/contracts";
import { clientQuestionSubject, spokenClientQuestion } from "@t3tools/shared/clientQuestions";

// Store only references in the call. Re-read each item from the current board
// before showing it, including when new work has changed the order.
export interface CallFocus {
  current: string | null;
  previous: string | null;
  choices: readonly string[];
}

export function focusOn(focus: CallFocus, id: string) {
  if (focus.current !== id) {
    focus.previous = focus.current;
    focus.current = id;
  }
  focus.choices = [];
}

const words = (text: string) =>
  text
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^\p{L}\p{N}']+/gu, " ")
    .trim();
const ordinal =
  /^(?:the )?(first|second|third|fourth|fifth|last|[1-9]|1[0-2])(?: one| item| option)?$/;
const pronoun = /^(?:(?:this|that|it)(?: one| item| decision)?|the same one)$/;
const command =
  /^(open|pull up|show me|bring up|take me to|tell me about|what about|what's happening with|what happened with|what's going on with|explain|talk me through|walk me through) (.+)$/;
const openVerb = /^(open|pull up|show me|bring up|take me to)$/;
export const cardTitle = (entry: Entry) =>
  entry.kind === "approval"
    ? "an approval"
    : (entry.kind === "externalInbox" ? spokenClientQuestion(entry.title) : entry.title)
        .replace(/\s+/g, " ")
        .slice(0, 80);
export const cardDetail = (entry: Entry) =>
  entry.kind === "approval"
    ? "Review the details on screen."
    : entry.detail.replace(/\s+/g, " ").slice(0, 150);
function describe(entry: Entry) {
  const title = cardTitle(entry);
  const detail = cardDetail(entry);
  return (
    detail && detail !== title ? [title.replace(/[.!?]+$/, ""), detail].join(". ") : title
  ).replace(/([^.!?])$/, "$1.");
}
function match(entries: readonly Entry[], query: string) {
  const terms = words(query)
    .split(" ")
    .filter(
      (term) =>
        !/^(?:the|a|an|for|about|with|my|our|that|please|issue|item|decision|question|client|s)$/.test(
          term,
        ),
    );
  if (!terms.length) return [];
  const hasTerms = (s: string) => {
    const tokens = new Set(words(s).replace(/'s\b/g, "").split(" "));
    return terms.every((term) => tokens.has(term.replace(/'s$/, "")));
  };
  const titles = entries.filter((entry) => hasTerms(entry.title));
  return titles.length
    ? titles
    : entries.filter(
        (entry) => entry.kind !== "approval" && hasTerms(entry.title + " " + entry.detail),
      );
}

interface FocusResult {
  tool: string;
  speech: string;
  actions: VoiceDirectorScreenAction[];
  suggestions: string[];
  focused?: Entry;
}

export function resolveCallFocus(
  text: string,
  agenda: readonly Entry[],
  focus: CallFocus,
  presented: readonly string[],
  board?: Pick<DirectorBoard, "items">,
  names?: ReadonlyMap<string, string>,
): FocusResult | null {
  const line = words(text)
    .replace(/ please$/, "")
    .replace(/^(?:(?:ok|okay|and|so|please|now) )*(?:(?:can|could|would) you (?:please )?)?/, "")
    .replace(/^(?:pull|bring) (it|this|that) up$/, "open $1");
  const request = command.exec(line);
  const question = request?.[2] ?? line;
  const next = /^(?:what(?:'s| is) next|what else|(?:the )?next(?: one| item| decision)?)$/.test(
    question,
  );
  const back = /^(?:go back|go back to (?:that|the previous one)|previous one)$/.test(line);
  const compare = /^compare (?:those|them|these|the first two|those two|these two)$/.test(line);
  const evidence =
    /^(?:what (?:do|would) you (?:recommend|suggest)(?: (?:for|on) (?:this|that)(?: one)?)?|what would you do|what(?:'s| is) your recommendation|what (?:did|have) you check(?:ed)?|what(?:'s| is) the evidence)$/.test(
      line,
    );
  const owner =
    /^(?:who(?:'s| is) (?:on|handling|working on|assigned to)|who (?:owns|has)) (?:it|this|that)(?: one| item)?$/.test(
      line,
    );
  const explain =
    owner ||
    evidence ||
    /^(?:tell me more|what(?:'s| is) (?:the question|the decision|blocking (?:it|that))|what do (?:you|they) need from me|why is (?:it|that) (?:urgent|blocked)|what should (?:we|i) (?:do|tackle) first|what's most urgent|what do i need to decide)$/.test(
      line,
    );
  const ordinalMatch = ordinal.exec(question);
  const choices = focus.choices.length ? focus.choices : presented;
  const find = (id: string | null) => agenda.find((entry) => entry.id === id);
  const clarify = (speech: string, entries: readonly Entry[] = []): FocusResult => ({
    speech,
    tool: "clarify_focus",
    actions: entries.map((entry) => entry.action),
    suggestions: entries.length ? ["The First One", "The Second One"] : ["What's on My Agenda?"],
  });
  const stale = () =>
    clarify("I can't find that on the current agenda. Want to review what's open?");
  if (compare) {
    const ids =
      focus.choices.length || line === "compare the first two" || !focus.previous
        ? choices.slice(0, 2)
        : [focus.previous, focus.current];
    const a = find(ids[0] ?? null),
      b = find(ids[1] ?? null);
    if (!a || !b || a.id === b.id) return clarify("Which two items would you like to compare?");
    focus.choices = [a.id, b.id];
    const priority =
      a.urgent !== b.urgent
        ? a.urgent
          ? "The first is marked urgent. "
          : "The second is marked urgent. "
        : "";
    return {
      tool: "compare_agenda",
      speech:
        "First, " +
        describe(a) +
        " Second, " +
        describe(b) +
        " " +
        priority +
        "Which one should we open?",
      actions: [a.action, b.action],
      suggestions: ["Open the First One", "Open the Second One"],
    };
  }
  let entry: Entry | undefined;
  if (next) {
    if (focus.choices.length)
      return clarify(
        "Which item should we start from?",
        focus.choices.flatMap((id) => find(id) ?? []),
      );
    if (!focus.current && !request) return null;
    const index = focus.current ? presented.indexOf(focus.current) : -1;
    if (index < 0) return stale();
    entry = presented
      .slice(index + 1)
      .map(find)
      .find((item) => !!item);
    if (!entry) return clarify("That was the last open item. Want a fresh look at the agenda?");
  } else if (back) {
    if (!focus.previous) return clarify("There's no previous item in this call.");
    entry = find(focus.previous);
  } else if (ordinalMatch) {
    const token = ordinalMatch[1]!;
    const index =
      token === "last"
        ? choices.length - 1
        : /^\d+$/.test(token)
          ? Number(token) - 1
          : ["first", "second", "third", "fourth", "fifth"].indexOf(token);
    entry = find(choices[index] ?? null);
  } else if (explain || (request && pronoun.test(question))) {
    if (focus.choices.length > 1 && !/first|most urgent/.test(line))
      return clarify(
        "Which one do you mean?",
        focus.choices.flatMap((id) => find(id) ?? []),
      );
    entry = /first|most urgent/.test(line)
      ? agenda.find((e) => e.kind !== "stopped")
      : find(focus.current);
    if (!entry && !focus.current && !request) return null;
  } else {
    if (
      !request ||
      /^(?:(?:the|that|this|my|our|a) )?(?:agenda|today|what's open|my day|day|(?:director )?(?:thread|conversation|chat)|(?:visual )?preview|browser|sign in|provider accounts|accounts|queue|what needs my attention)$/.test(
        question,
      )
    )
      return null;
    if (/\b(?:approve|deny|send|cancel|delete|pause|retry|pay|sign in|log in)\b/.test(question))
      return null;
    const matches = match(agenda, question);
    if (matches.length === 0 && /^(?:the )?(?:pr|pull request)$/.test(question))
      matches.push(...agenda.filter((entry) => entry.kind === "pr"));
    if (!matches.length) return null;
    if (matches.length > 1) {
      const options = matches.slice(0, 3);
      focus.choices = options.map((item) => item.id);
      const names = options.map((option) =>
        option.kind === "externalInbox" ? clientQuestionSubject(option.title) : cardTitle(option),
      );
      const list = new Intl.ListFormat("en", { type: "disjunction" }).format(names);
      return clarify("Do you mean " + list + "?", options);
    }
    entry = matches[0];
  }
  if (!entry) return stale();
  const open =
    back ||
    openVerb.test(request?.[1] ?? "") ||
    (!request && !!ordinalMatch && focus.choices.length > 0);
  if (open && entry.action.url && !/^https?:\/\//i.test(entry.action.url))
    return clarify("I can't open that link. Want to review the agenda?");
  focusOn(focus, entry.id);
  const title = cardTitle(entry);
  const source = board?.items.find((item) => item.id === entry?.id && item.state === "needs_owner");
  if (owner) {
    const name = source?.laneAgentId ? names?.get(source.laneAgentId) : null;
    return {
      tool: "agenda_detail",
      focused: entry,
      speech: name
        ? `${name} has ${title}.`
        : source && !source.laneAgentId
          ? "No agent is assigned to that item."
          : "I can't verify an assigned agent for that one.",
      actions: [{ ...entry.action, autoOpen: false }],
      suggestions: ["Show Me That One", "What's Next?"],
    };
  }
  const suggestions = ["Open That"];
  if (entry.kind === "question" && source?.questionKind === "run_again")
    suggestions.push("Retry That One");
  if (entry.kind === "question" && !evidence && source?.directorRecommendation)
    suggestions.push("What Do You Recommend?");
  suggestions.push("What's Next?");
  const advice = source?.directorRecommendation?.trim();
  const checked = source?.directorChecked?.trim();
  if (evidence && source && (advice || checked)) {
    const notes = [
      advice && (advice.length > 250 ? "The full recommendation is on the card." : advice),
      checked
        ? checked.length > 250
          ? "The verification notes are on the card."
          : "Here's what I checked. " + checked
        : "I don't have verification notes yet.",
    ];
    return {
      tool: "decision_brief",
      focused: entry,
      speech: notes.filter(Boolean).join(" "),
      actions: [{ ...entry.action, autoOpen: false }],
      suggestions,
    };
  }
  const suggestion =
    entry.kind === "externalInbox"
      ? "I'd review the client conversation before replying."
      : entry.kind === "sign_in"
        ? "You'll need to sign in on screen."
        : entry.kind === "pr"
          ? "I'd check the changes and tests before merging."
          : entry.kind === "approval"
            ? ""
            : entry.urgent
              ? "It's marked urgent."
              : "";
  return {
    tool: open ? "open_screen_action" : "agenda_detail",
    focused: entry,
    speech: open
      ? "Opening " + title + "."
      : [describe(entry), suggestion].filter(Boolean).join(" "),
    actions: [{ ...entry.action, autoOpen: open }],
    suggestions: open ? ["Tell Me More", "What's Next?"] : suggestions,
  };
}
