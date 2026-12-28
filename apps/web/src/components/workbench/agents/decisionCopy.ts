import type { DirectorItem } from "@t3tools/contracts";
import { handlingLine, holdLabel, nameAgents, plainAsk } from "@t3tools/shared/director2Board";
import {
  formatExternalChannel,
  formatExternalQuestionPrompt,
  formatExternalWaitAge,
} from "@t3tools/shared/externalInboxFormat";

import { formatSpendAmount } from "../agentAccounts.logic";
import { calmText, titleCaseLabel, type OtherDecisionSource } from "./calmInbox.logic";

const WAITING_REASON = {
  question: "The agent is waiting for your answer before it continues.",
  suggestion: "The Director needs your go-ahead to start this work.",
  stopped: "The work stopped before it finished. You can try it again.",
  handling: "The Director is taking care of this work.",
};

/** A board item in plain words: its title, why it waits, and what it asks. */
export function itemDecisionCopy(
  item: DirectorItem,
  kind: keyof typeof WAITING_REASON,
  agentNames?: ReadonlyMap<string, string>,
) {
  const reason = holdLabel(item.holdReason) ?? WAITING_REASON[kind];
  let ask = reason;
  if (kind === "handling")
    ask =
      item.handlingReason === "final_failure"
        ? "The run stopped. The Director is working out another way."
        : handlingLine(item);
  else if (kind === "question" && item.question) ask = plainAsk(item);
  else if (kind === "suggestion") ask = item.spec;
  return {
    title: titleCaseLabel(calmText(item.title, "Director Item")),
    reason,
    ask: calmText(agentNames ? nameAgents(ask, agentNames) : ask, reason),
  };
}

/** An approval, check-in, voice ask, pull request or Team Inbox question in plain words. */
export function decisionCopy(source: OtherDecisionSource) {
  switch (source.kind) {
    case "approval": {
      const approval = source.approval;
      switch (approval._tag) {
        case "secret_use":
          return {
            title: "Permission to use a key",
            ask: calmText(approval.purpose, "The agent needs your permission to use a saved key."),
            action: "Review",
          };
        case "spend":
          return {
            title: `Approve ${calmText(formatSpendAmount(approval.amount, approval.currency), "the requested amount")}`,
            ask: calmText(approval.purpose, "The agent is waiting for your spending approval."),
            action: "Review",
          };
        case "sign_in":
          return {
            title: `Sign in at ${calmText(approval.host, "the requested site")}`,
            ask: "Sign in yourself, then tell the agent when you are done.",
            action: "Sign In",
          };
      }
    }
    case "task":
      return {
        title: calmText(source.task.title, "Agent request"),
        ask: calmText(
          source.task.request?.questions?.[0]?.question ?? source.task.detail,
          source.task.need === "check-in"
            ? "The agent is waiting for your review."
            : "The agent is waiting for your decision.",
        ),
        action: source.task.need === "input" ? "Answer" : "Review",
      };
    case "voice":
      return {
        title: "Finish this on screen",
        ask: calmText(source.ask.text, "A request made by voice needs your attention."),
        action: "Done",
      };
    case "pr":
      return {
        title: calmText(source.pr.title, `Pull request #${source.pr.number}`),
        ask: "Review this pull request and merge it when it is ready.",
        action: "Review PR",
      };
    case "externalInbox": {
      const waitAge = formatExternalWaitAge(source.question.ageMinutes);
      const sheetSubtitle = [
        formatExternalChannel(source.question.channel),
        source.question.subject ? calmText(source.question.subject, "") : "",
        waitAge ? `Waiting ${waitAge}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        title: source.question.clientName
          ? `Team Inbox asks about ${calmText(source.question.clientName, "a client")}`
          : "Team Inbox has a question",
        ask: calmText(
          formatExternalQuestionPrompt(source.question.question, source.question.clientName),
          "Team Inbox is waiting for your guidance.",
        ),
        sheetSubtitle: sheetSubtitle || "Team Inbox Client Question",
        action: "Answer",
      };
    }
  }
}
