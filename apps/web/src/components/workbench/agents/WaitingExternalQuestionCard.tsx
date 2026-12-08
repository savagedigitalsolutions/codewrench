import type { DirectorWaitingExternalQuestion, EnvironmentId } from "@t3tools/contracts";
import { CheckCircle2, Copy, ExternalLink, MessageSquare, Send, XCircle } from "lucide-react";
import { useState } from "react";

import { useOpenLink } from "../../../browser/useOpenLink";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Textarea } from "../../ui/textarea";
import {
  formatExternalChannel,
  formatExternalQuestionPrompt,
  formatExternalReasons,
  formatExternalRepliedSince,
  formatExternalWaitAge,
  messageSpeakerLabel,
  externalAnswerConfirmation,
  externalAnswerScopeHint,
  externalRepliedSinceAsked,
} from "@t3tools/shared/externalInboxFormat";
import { useDirectorCommand } from "./useDirector2";

/**
 * An open Team Inbox question from Team Inbox Team Chat. Owner can answer directly here, mark it as
 * needing no reply, or open the full thread in Team Inbox.
 */
export function WaitingExternalQuestionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly question: DirectorWaitingExternalQuestion;
  readonly onAnswered?: (() => void) | undefined;
  readonly calm?: boolean | undefined;
}) {
  const { environmentId, question } = props;
  const openLink = useOpenLink(null);
  const directorCommand = useDirectorCommand(environmentId);
  const [answer, setAnswer] = useState("");
  // Answers teach Team Inbox for future clients unless Owner keeps one to this client, as in the portal.
  const [thisClientOnly, setThisClientOnly] = useState(false);
  const [sent, setSent] = useState<{
    readonly thisClientOnly: boolean;
    readonly sharedAnswerSaved: boolean | null;
  }>({ thisClientOnly: false, sharedAnswerSaved: null });
  // Read once: the label says when the reply went out, not a clock that keeps ticking.
  const [renderedAtMs] = useState(() => Date.now());
  const [outcome, setOutcome] = useState<"answered" | "dismissed" | null>(null);
  // Closing a question cannot be undone from here, so the button asks for a second press.
  const [confirmingDismiss, setConfirmingDismiss] = useState(false);

  const answerKey = `externalInbox:${question.id}`;
  const dismissKey = `externalInbox:dismiss:${question.id}`;
  const pendingAnswer = directorCommand.pending === answerKey;
  const pendingDismiss = directorCommand.pending === dismissKey;
  const pending = pendingAnswer || pendingDismiss;
  const trimmed = answer.trim();

  const displayQuestion = formatExternalQuestionPrompt(question.question, question.clientName);
  // Only a reply after the shown question counts; an older one does not answer it.
  const repliedLabel = formatExternalRepliedSince(
    externalRepliedSinceAsked(question),
    renderedAtMs,
  );
  const earlierCount = question.collapsedQuestionIds?.length ?? 0;
  const channelLabel = formatExternalChannel(question.channel);
  const reasonBadges = formatExternalReasons(question.reasons);
  const recentMessages = question.recentMessages ?? [];
  // A holding reply ("I will check with my manager") is not an answer Owner would approve as his own.
  const proposedIsHoldingReply = (question.reasons ?? []).some((reason) =>
    reason.trim().toLowerCase().startsWith("holding_reply"),
  );
  const showThreadHistory =
    recentMessages.length > 1 ||
    (recentMessages.length === 1 &&
      recentMessages[0]!.body.trim() !== (question.clientMessage ?? "").trim());

  const submitDecision = async (mode: "answer" | "dismiss") => {
    if (mode === "answer" && !trimmed) return;
    if (pending || outcome !== null) return;
    if (mode === "dismiss" && !confirmingDismiss) {
      setConfirmingDismiss(true);
      return;
    }
    setConfirmingDismiss(false);
    const result = await directorCommand.run(
      {
        _tag: "external_inbox.answer",
        questionId: question.id,
        answer: trimmed,
        ...(thisClientOnly ? { thisClientOnly: true } : {}),
        ...(mode === "dismiss" ? { noReplyNeeded: true } : {}),
      },
      {
        key: mode === "dismiss" ? dismissKey : answerKey,
        success:
          mode === "dismiss"
            ? "Marked Team Inbox's question as no reply needed."
            : (sentResult) =>
                externalAnswerConfirmation(thisClientOnly, sentResult.externalSharedAnswerSaved),
        failure:
          mode === "dismiss"
            ? "Could not mark question as no reply needed"
            : "Could not send answer to Team Inbox",
      },
    );
    if (result !== null) {
      setSent({ thisClientOnly, sharedAnswerSaved: result.externalSharedAnswerSaved ?? null });
      setOutcome(mode === "dismiss" ? "dismissed" : "answered");
      props.onAnswered?.();
    }
  };

  return (
    <div
      data-testid={`waiting-externalInbox-${question.id}`}
      data-wb-task-card={props.calm ? undefined : ""}
      data-wb-task-section="needs-you"
      className={
        props.calm ? "grid gap-3.5" : "grid gap-3 rounded-lg border border-border bg-card p-3.5"
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          {!props.calm && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={question.urgent ? "warning" : "info"} size="sm">
                <MessageSquare aria-hidden className="size-3" />
                {question.urgent ? "Team Inbox · Urgent" : "Team Inbox"}
              </Badge>
              {question.clientName ? (
                <span className="text-xs font-medium text-foreground">{question.clientName}</span>
              ) : null}
              {channelLabel ? (
                <span className="text-2xs text-muted-foreground">· {channelLabel}</span>
              ) : null}
              {formatExternalWaitAge(question.ageMinutes) ? (
                <span className="text-2xs text-muted-foreground">
                  · Waiting {formatExternalWaitAge(question.ageMinutes)}
                </span>
              ) : null}
            </div>
          )}

          {(question.urgent || repliedLabel || earlierCount > 0 || reasonBadges.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {repliedLabel ? (
                <Badge variant="success" size="sm">
                  <CheckCircle2 aria-hidden className="size-3" />
                  {repliedLabel}
                </Badge>
              ) : null}
              {earlierCount > 0 ? (
                <Badge variant="outline" size="sm">
                  {earlierCount === 1 ? "1 Earlier Question" : `${earlierCount} Earlier Questions`}
                </Badge>
              ) : null}
              {question.urgent && props.calm ? (
                <Badge variant="warning" size="sm">
                  Urgent
                </Badge>
              ) : null}
              {reasonBadges.map((label) => (
                <Badge key={label} variant="outline" size="sm">
                  {label}
                </Badge>
              ))}
            </div>
          )}

          <p className="text-sm font-medium leading-relaxed text-foreground">{displayQuestion}</p>

          {!props.calm && question.subject ? (
            <p className="truncate text-xs text-muted-foreground">Subject: {question.subject}</p>
          ) : null}
        </div>

        {question.portalUrl ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void openLink(question.portalUrl)}
          >
            Open in Portal
            <ExternalLink aria-hidden className="size-3" />
          </Button>
        ) : null}
      </div>

      {question.clientMessage ? (
        <div className="space-y-1 rounded-md border border-border bg-muted px-3 py-2 text-xs text-foreground">
          <div className="text-2xs font-medium text-muted-foreground">Latest Client Message</div>
          <p className="whitespace-pre-wrap leading-relaxed">{question.clientMessage}</p>
        </div>
      ) : null}

      {showThreadHistory ? (
        <details className="rounded-md border border-border bg-background px-3 py-2 text-xs">
          <summary className="cursor-pointer font-medium text-muted-foreground select-none">
            Recent Conversation ({recentMessages.length}{" "}
            {recentMessages.length === 1 ? "Message" : "Messages"})
          </summary>
          <div className="mt-2 space-y-2 border-t border-border pt-2">
            {recentMessages.map((msg, index) => (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- A fixed, ordered history: two messages can share a timestamp.
                key={`${index}-${msg.createdAt}-${msg.direction}`}
                className={
                  msg.direction === "INBOUND"
                    ? "rounded-md bg-muted px-2.5 py-1.5"
                    : "rounded-md border border-border bg-card px-2.5 py-1.5"
                }
              >
                <div className="mb-0.5 flex items-center justify-between gap-2 text-2xs text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {messageSpeakerLabel(msg.direction, msg.authorType, question.clientName)}
                  </span>
                </div>
                <p className="whitespace-pre-wrap text-foreground">{msg.body}</p>
              </div>
            ))}
          </div>
        </details>
      ) : null}

      {question.proposedReply ? (
        <div className="space-y-1.5 rounded-md border border-border bg-card px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-2xs font-medium text-muted-foreground">
              Team Inbox’s Holding / Drafted Reply
            </span>
            {outcome === null && !proposedIsHoldingReply ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                // Never overwrite what Owner has already typed.
                disabled={pending || trimmed.length > 0}
                onClick={() => {
                  setAnswer(question.proposedReply ?? "");
                  // Team Inbox's draft is written to this client, not a rule for future clients.
                  setThisClientOnly(true);
                }}
              >
                <Copy aria-hidden className="size-3" />
                Use Draft
              </Button>
            ) : null}
          </div>
          <p className="whitespace-pre-wrap leading-relaxed text-foreground">
            {question.proposedReply}
          </p>
        </div>
      ) : null}

      {outcome !== null ? (
        <p className="flex items-center gap-1.5 text-xs font-medium text-success">
          <CheckCircle2 className="size-3.5" />
          {outcome === "dismissed"
            ? "Marked as no reply needed in Team Inbox."
            : externalAnswerConfirmation(sent.thisClientOnly, sent.sharedAnswerSaved)}
        </p>
      ) : (
        <div className="grid gap-2.5">
          {repliedLabel ? (
            <p className="text-xs text-muted-foreground">
              The client already has a reply. Choose No Reply Needed unless Team Inbox still owes
              them an answer.
            </p>
          ) : null}
          {earlierCount > 0 ? (
            <p className="text-xs text-muted-foreground">
              This card stands for {earlierCount + 1} open questions on the same conversation.{" "}
              {repliedLabel
                ? "An answer or No Reply Needed closes all of them."
                : "An answer closes all of them; No Reply Needed closes the newest only."}
            </p>
          ) : null}
          <Textarea
            aria-label="Answer for Team Inbox"
            placeholder="Tell Team Inbox how to answer (or add an optional note before choosing No Reply Needed)…"
            rows={3}
            value={answer}
            disabled={pending}
            onChange={(event) => {
              setAnswer(event.target.value);
              setConfirmingDismiss(false);
            }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                void submitDecision("answer");
              }
            }}
          />
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <label className="flex items-start gap-2 text-xs text-muted-foreground select-none">
              <input
                type="checkbox"
                checked={thisClientOnly}
                disabled={pending}
                onChange={(event) => setThisClientOnly(event.target.checked)}
              />
              <span>
                <strong className="font-medium text-foreground">This Client Only</strong>{" "}
                <span className="text-muted-foreground">
                  {externalAnswerScopeHint(thisClientOnly)}
                </span>
              </span>
            </label>
            <div data-wb-task-actions="" className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={confirmingDismiss ? "destructive" : repliedLabel ? "default" : "outline"}
                disabled={pending}
                onClick={() => void submitDecision("dismiss")}
                onBlur={() => setConfirmingDismiss(false)}
              >
                <XCircle aria-hidden />
                {pendingDismiss
                  ? "Closing…"
                  : confirmingDismiss
                    ? "Confirm: Close With No Reply"
                    : "No Reply Needed"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={repliedLabel ? "outline" : "default"}
                disabled={!trimmed || pending}
                onClick={() => void submitDecision("answer")}
              >
                <Send aria-hidden />
                {pendingAnswer ? "Sending…" : "Send Answer"}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
