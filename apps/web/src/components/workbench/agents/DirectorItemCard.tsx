import type { DirectorItem, DirectorLane, EnvironmentId } from "@t3tools/contracts";
import { itemModelLine, itemRunStatus } from "@t3tools/shared/director2Board";
import { Check, CircleDashed, MessageSquare, Monitor, RotateCcw, UserRound, X } from "lucide-react";
import { useId, useState } from "react";

import { formatRelativeTimeLabel } from "../../../timestampFormat";
import { Button } from "../../ui/button";
import { Textarea } from "../../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { AgentAvatar } from "../AgentAvatar";
import { ItemWatchButton } from "../AgentWatch";
import type { OpenTarget } from "../AgentTaskCard";
import { agentName } from "../agentTasks.logic";
import type { AgentProfile } from "../workbenchPreferences";
import {
  ITEM_STATE_LABEL,
  answerCommand,
  answerChoices,
  canReply,
  evidenceChips,
  holdLabel,
  nameAgents,
  primaryAnswerKey,
  type AnswerChoice,
} from "./director2.logic";
import type { useDirectorCommand } from "./useDirector2";

const OPEN_STATES = new Set(["queued", "running", "verifying", "needs_owner"]);

/**
 * One piece of the Director's work as a card, in the same shell as a task card: the agent on it,
 * what state it is in and why, what will prove it done, and the buttons that act on it in place
 * (answer, Retry, Reassign, Cancel, Open, Watch).
 */
export function DirectorItemCard({
  environmentId,
  item,
  profiles,
  team,
  lane,
  nowMs,
  command,
  onOpen,
  suggestion,
  notNow,
  onClose,
  waitingOn,
}: {
  environmentId: EnvironmentId;
  item: DirectorItem;
  profiles: ReadonlyMap<string, AgentProfile>;
  /** Agents work can be handed to. */
  team: ReadonlyArray<AgentProfile>;
  lane: DirectorLane | undefined;
  nowMs: number;
  command: ReturnType<typeof useDirectorCommand>;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
  /** What this work is waiting on, in a few words; shown under the title when there is one. */
  waitingOn?: string | null | undefined;
  /**
   * Set while this is a suggestion waiting for a yes: Do It starts exactly this item, Not Now puts
   * it aside on this device (it is not cancelled), and Bring back undoes that.
   */
  suggestion?:
    | {
        readonly aside: boolean;
        readonly onNotNow: () => void;
        readonly onBringBack: () => void;
      }
    | undefined;
  /**
   * Set on a question for the owner: Not Now hides it for three days on every device, and Bring
   * Back undoes that early.
   */
  notNow?:
    | {
        readonly later: boolean;
        readonly onNotNow: () => void;
        readonly onBringBack: () => void;
      }
    | undefined;
  /**
   * Set on work that stopped: Close takes the card off Today on every device. The item stays
   * stopped, and Retry on Work still runs it again.
   */
  onClose?: (() => void) | undefined;
}) {
  const id = useId();
  const agent = item.laneAgentId ? profiles.get(item.laneAgentId) : undefined;
  const modelLine = itemModelLine(item);
  // A request one agent filed for another: who asked, when that is not the agent doing it.
  const asker =
    item.requestedByAgentId && item.requestedByAgentId !== item.laneAgentId
      ? profiles.get(item.requestedByAgentId)
      : undefined;
  const requester = asker ? agentName(asker.name) : null;
  const names = new Map([...profiles].map(([key, profile]) => [key, agentName(profile.name)]));
  const [reassigning, setReassigning] = useState(false);
  const [replying, setReplying] = useState(false);
  const hintId = useId();
  const [reply, setReply] = useState("");
  const busy = command.pending?.endsWith(`:${item.id}`) ? command.pending.split(":")[0] : null;
  // "Your OK" is given by answering; while the question is something else it only confuses.
  const chips = evidenceChips(item).filter(
    (chip) =>
      chip.kind !== "owner_approval" ||
      item.state !== "needs_owner" ||
      item.questionKind === "confirm_done",
  );
  const open = OPEN_STATES.has(item.state);
  const hold =
    holdLabel(item.holdReason) ??
    (item.questionsHold ? "Held: This Department Has Questions Waiting" : null);
  const secondRead = item.stopSecondRead?.verdict === "clear" ? item.stopSecondRead : null;
  // Close (below) sends the cancel answer, so it is not offered twice.
  const choices =
    item.state === "needs_owner"
      ? answerChoices(item).filter((choice) => choice.key !== "cancel")
      : [];
  // One answer leads; the rest are there but quieter.
  const primary = primaryAnswerKey(choices);
  // A question with no one-press answer: its button opens the answer box instead of sending.
  const answerInWords = choices.some((choice) => choice.needsNote);
  const answer = (choice: AnswerChoice) =>
    command.run(answerCommand(item.id, choice), {
      key: `answer-${choice.key}:${item.id}`,
      success: choice.note
        ? "Sent your answer"
        : choice.key === "close"
          ? `Closed "${item.title}"`
          : `${choice.label}: done`,
      failure: "Could not save your answer",
    });
  const sendReply = async () => {
    const note = reply.trim();
    if (!note) return;
    if (await answer({ key: "reply", decision: "retry", label: "Reply", note })) {
      setReply("");
      setReplying(false);
    }
  };
  return (
    <article
      data-wb-task-card=""
      data-wb-d2-item=""
      data-wb-task-section={item.state === "needs_owner" ? "needs-you" : item.state}
      aria-label={`${item.title}, ${ITEM_STATE_LABEL[item.state]}`}
    >
      <div data-wb-task-card-head="">
        {agent ? (
          <AgentAvatar agent={agent} size={32} />
        ) : (
          <span data-wb-task-avatar="">
            <UserRound size={16} aria-hidden />
          </span>
        )}
        <span data-wb-board-text="">
          <strong>{item.title}</strong>
          <small>
            {agent ? agentName(agent.name) : "No Agent Yet"} · {itemRunStatus(item, nowMs)}
          </small>
          {/* A held item already says why in the line above. */}
          {hold && <small>{hold}</small>}
          {waitingOn && waitingOn !== hold && <small data-wb-d2-waiting-on="">{waitingOn}</small>}
          {requester && <small data-wb-d2-requester="">Asked for by {requester}</small>}
          {modelLine && (
            <Tooltip>
              <TooltipTrigger render={<small tabIndex={0} data-wb-d2-model="" />}>
                {modelLine.text}
                <span className="sr-only">. {modelLine.reason}</span>
              </TooltipTrigger>
              <TooltipPopup side="top">{modelLine.reason}</TooltipPopup>
            </Tooltip>
          )}
        </span>
        <span data-wb-board-badge="" data-wb-d2-state={item.state}>
          {ITEM_STATE_LABEL[item.state]}
        </span>
        {lane?.computerId && (
          // The live thumbnail from the agent's computer lands here (Director 2.0 PR 8).
          <span data-wb-d2-computer-slot="">
            <Monitor size={14} aria-hidden />
            <span className="sr-only">Works on its own computer</span>
          </span>
        )}
      </div>
      {item.state === "needs_owner" && item.question && (
        <p data-wb-task-detail="" data-wb-d2-question="">
          {nameAgents(item.question, names)}
        </p>
      )}
      {item.state === "needs_owner" && item.sourceClearedAt && (
        <small data-wb-d2-source-cleared="">
          The problem behind this looks gone. If you handled it, close it as handled.
        </small>
      )}
      {secondRead && item.state !== "done" && (
        <small data-wb-d2-second-read="">Cleared by Second Read: {secondRead.reason}</small>
      )}
      {item.lastError && item.state !== "done" && (
        <p data-wb-task-detail="" data-wb-d2-last-error="">
          {nameAgents(item.lastError, names)}
        </p>
      )}
      {chips.length > 0 && (
        <ul data-wb-d2-evidence="" aria-label="What proves it is done">
          {chips.map((chip) => (
            <li key={`${chip.kind}:${chip.title}`} data-met={chip.met || undefined}>
              <Tooltip>
                <TooltipTrigger render={<span tabIndex={0} data-wb-d2-chip="" />}>
                  {chip.met ? (
                    <Check size={12} aria-hidden />
                  ) : (
                    <CircleDashed size={12} aria-hidden />
                  )}
                  {chip.label}
                  <span className="sr-only">
                    {chip.met ? " (proved)" : " (to prove)"}: {chip.title}
                  </span>
                </TooltipTrigger>
                <TooltipPopup side="top">{chip.title}</TooltipPopup>
              </Tooltip>
            </li>
          ))}
        </ul>
      )}
      {item.attempts > 1 && (
        <small data-wb-d2-attempts="">
          Try {item.attempts} of {item.maxAttempts}
        </small>
      )}
      {item.dispatchAcceptedAt && item.state !== "done" && (
        <small data-wb-d2-accepted="">
          Started by you {formatRelativeTimeLabel(item.dispatchAcceptedAt)}
        </small>
      )}
      <div data-wb-task-actions="">
        {suggestion && (
          <>
            {!suggestion.aside && (
              <Button
                size="sm"
                disabled={busy !== null}
                onClick={() =>
                  void command.run(
                    { _tag: "item.dispatch", itemId: item.id },
                    {
                      key: `dispatch:${item.id}`,
                      success: `Started "${item.title}"`,
                      failure: "Could not start it",
                    },
                  )
                }
              >
                {busy === "dispatch" ? "Starting…" : "Do It"}
              </Button>
            )}
            {suggestion.aside ? (
              <Button size="sm" variant="outline" onClick={suggestion.onBringBack}>
                Bring Back
              </Button>
            ) : (
              <Button size="sm" variant="ghost" onClick={suggestion.onNotNow}>
                Not Now
              </Button>
            )}
          </>
        )}
        {choices.map((choice) => {
          const button = (
            <Button
              key={choice.key}
              size="sm"
              variant={choice.key === primary ? "default" : "outline"}
              disabled={busy !== null}
              {...(choice.needsNote ? { "aria-expanded": replying } : {})}
              {...(choice.hint ? { "aria-describedby": `${hintId}-${choice.key}` } : {})}
              onClick={() => (choice.needsNote ? setReplying(true) : void answer(choice))}
            >
              {busy === `answer-${choice.key}` ? "Saving…" : choice.label}
            </Button>
          );
          return choice.hint ? (
            <span key={choice.key} data-wb-choice-hint="">
              {button}
              <small id={`${hintId}-${choice.key}`}>{choice.hint}</small>
            </span>
          ) : (
            button
          );
        })}
        {item.state === "needs_owner" && canReply(item) && !answerInWords && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== null}
            aria-expanded={replying}
            onClick={() => setReplying((current) => !current)}
          >
            <MessageSquare size={14} aria-hidden />
            Reply
          </Button>
        )}
        {item.state === "failed" && (
          <Button
            size="sm"
            variant={onClose ? "default" : "outline"}
            disabled={busy !== null}
            onClick={() =>
              void command.run(
                { _tag: "item.retry", itemId: item.id },
                {
                  key: `retry:${item.id}`,
                  success: `"${item.title}" will run again`,
                  failure: "Could not retry it",
                },
              )
            }
          >
            <RotateCcw size={14} aria-hidden />
            {busy === "retry" ? "Retrying…" : "Retry"}
          </Button>
        )}
        {open && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== null}
            aria-expanded={reassigning}
            aria-controls={`${id}-reassign`}
            onClick={() => setReassigning((value) => !value)}
          >
            {busy === "reassign" ? "Moving…" : "Reassign"}
          </Button>
        )}
        {item.state === "needs_owner" && notNow && (
          <Button
            size="sm"
            variant="ghost"
            onClick={notNow.later ? notNow.onBringBack : notNow.onNotNow}
          >
            {notNow.later ? "Bring Back" : "Not Now"}
          </Button>
        )}
        {item.state === "needs_owner" && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            onClick={() => void answer({ key: "close", decision: "cancel", label: "Close" })}
          >
            <X size={14} aria-hidden />
            {busy === "answer-close" ? "Closing…" : "Close"}
          </Button>
        )}
        {item.threadId && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onOpen({ environmentId, threadId: item.threadId! }, item.laneAgentId)}
          >
            <MessageSquare size={14} aria-hidden />
            Open
          </Button>
        )}
        {item.threadId && (
          <ItemWatchButton environmentId={environmentId} threadId={item.threadId} />
        )}
        {item.state === "failed" && onClose && (
          <Button size="sm" variant="ghost" onClick={onClose}>
            <X size={14} aria-hidden />
            Close
          </Button>
        )}
        {suggestion && !suggestion.aside && (
          // Nothing ran yet, so closing a suggestion needs no second ask.
          <Button
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            onClick={() =>
              void command.run(
                { _tag: "item.cancel", itemId: item.id },
                {
                  key: `cancel:${item.id}`,
                  success: `Closed "${item.title}"`,
                  failure: "Could not close it",
                },
              )
            }
          >
            <X size={14} aria-hidden />
            {busy === "cancel" ? "Closing…" : "Close"}
          </Button>
        )}
        {open && item.state !== "needs_owner" && !(suggestion && !suggestion.aside) && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy !== null}
            onClick={() => {
              if (!window.confirm(`Cancel "${item.title}"? Work it already did is kept.`)) return;
              void command.run(
                { _tag: "item.cancel", itemId: item.id },
                {
                  key: `cancel:${item.id}`,
                  success: `Cancelled "${item.title}"`,
                  failure: "Could not cancel it",
                },
              );
            }}
          >
            <X size={14} aria-hidden />
            {busy === "cancel" ? "Cancelling…" : "Cancel"}
          </Button>
        )}
      </div>
      {replying && (
        <div data-wb-d2-reply="">
          <Textarea
            aria-label={`Your answer to ${item.title}`}
            placeholder="Your answer. The agent runs again with it."
            maxLength={4000}
            value={reply}
            autoFocus
            onChange={(event) => setReply(event.target.value)}
          />
          <div data-wb-task-actions="">
            <Button
              size="sm"
              disabled={busy !== null || reply.trim().length === 0}
              onClick={() => void sendReply()}
            >
              {busy === "answer-reply"
                ? "Sending…"
                : answerInWords
                  ? "Answer and Continue"
                  : "Send"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setReplying(false)}>
              Discard
            </Button>
          </div>
        </div>
      )}
      {reassigning && (
        <div data-wb-d2-reassign="" id={`${id}-reassign`}>
          <label htmlFor={`${id}-agent`}>Hand it to</label>
          <select
            id={`${id}-agent`}
            defaultValue={item.laneAgentId ?? ""}
            disabled={busy !== null}
            onChange={async (event) => {
              const laneAgentId = event.target.value || null;
              const done = await command.run(
                { _tag: "item.reassign", itemId: item.id, laneAgentId },
                {
                  key: `reassign:${item.id}`,
                  success: laneAgentId
                    ? `Handed to ${names.get(laneAgentId) ?? "that agent"}`
                    : "The Director will pick an agent",
                  failure: "Could not reassign it",
                },
              );
              if (done) setReassigning(false);
            }}
          >
            <option value="">Let the Director pick</option>
            {team.map((member) => (
              <option key={member.id} value={member.id}>
                {agentName(member.name)}
              </option>
            ))}
          </select>
        </div>
      )}
    </article>
  );
}
