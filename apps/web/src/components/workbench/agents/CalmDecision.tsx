/* oxlint-disable shadcn/no-unknown-classes -- The Today layout and calm-decision.css define these feature classes. */
import type {
  AgentTaskItem,
  DirectorCommand,
  DirectorItem,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import {
  answerChoices,
  canReply,
  decisionShape,
  directorClosedKey,
  directorNotNowKey,
  evidenceChips,
  formatUsd,
  nameAgents,
  technicalDetail,
  type AnswerChoice,
} from "@t3tools/shared/director2Board";
import { Ellipsis, UserRound } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import { Sheet, SheetDescription, SheetHeader, SheetPopup, SheetTitle } from "../../ui/sheet";
import { Textarea } from "../../ui/textarea";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { OpenThreadButton } from "../AgentApprovalCards";
import { ThreadContextSnippet } from "../ThreadContextSnippet";
import { ItemWatchButton } from "../AgentWatch";
import { AgentAvatar } from "../AgentAvatar";
import { inboxPut, inboxRemove } from "../inboxStateStore";
import type { AgentProfile } from "../workbenchPreferences";
import { answerCommand } from "./director2.logic";
import { itemDecisionCopy } from "./decisionCopy";
import { JobContext } from "./JobContext";
import { DecisionAge } from "./DecisionAge";
import type { DecisionUrgencyReason } from "@t3tools/shared/calmInbox";
import { calmText, titleCaseLabel } from "./calmInbox.logic";
import type { useDirectorCommand } from "./useDirector2";
import "./calm-decision.css";

export interface CalmDecisionProps {
  readonly item: DirectorItem;
  /** Opens only the sheet when Sessions already renders the row and its Answer button. */
  readonly onOpen?: (threadId: ThreadId, agentId: string | null) => void;
  readonly onWatch?: (threadId: ThreadId) => void;
  readonly onSheetClose?: () => void;
  readonly kind: "question" | "stopped" | "suggestion" | "handling";
  readonly environmentId: EnvironmentId;
  readonly agentNames?: ReadonlyMap<string, string>;
  readonly profiles: ReadonlyMap<string, AgentProfile>;
  readonly team: ReadonlyArray<AgentProfile>;
  readonly command: ReturnType<typeof useDirectorCommand>;
  /** The Decide list's age chip: when it started waiting and whether it is stale. */
  readonly waiting?: { readonly at: string; readonly nowMs: number; readonly stale: boolean };
  /** Check-ins that only point at this item, shown here as context instead of their own card. */
  readonly checkIns?: ReadonlyArray<AgentTaskItem>;
  /** Incremented when a notification clicks through to this decision; opens its details sheet. */
  readonly focusNonce?: number;
  readonly onFocusConsumed?: () => void;
  /** Urgency badge metadata from calmInbox. */
  readonly urgency?: {
    readonly reason: DecisionUrgencyReason | null;
    readonly label: string | null;
  };
  /** Highlighted by Today keyboard triage (j/k). */
  readonly selected?: boolean;
  readonly onSelect?: () => void;
  readonly onActionComplete?: () => void;
  readonly keyboardAction?: {
    readonly nonce: number;
    readonly kind: "open" | "preview" | "snooze" | "choice";
    readonly choiceIndex?: number;
  } | null;
}

const HOST_ROOT_RE =
  /^(?:Users|home|var|tmp|etc|opt|private|proc|sys|dev|usr|root|srv|mnt|http:|https:|file:)\b/i;

function extractScopeChips(item: DirectorItem): string[] {
  const chips: string[] = [];
  const seen = new Set<string>();
  const addChip = (raw: string) => {
    const clean = raw.trim().replace(/^[`'"]+|[`'",.:;)]+$/g, "");
    if (!clean || clean.length > 64) return;
    if (clean.startsWith("/") || clean.startsWith("~") || HOST_ROOT_RE.test(clean)) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    chips.push(clean);
  };
  const corpus = [item.spec, item.question ?? ""].join("\n");
  for (const match of corpus.matchAll(
    /\b((?:[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]+)|(?:apps|packages|org|src|prisma|scripts)\/[A-Za-z0-9._/-]+)\b/g,
  )) {
    if (match[1]) addChip(match[1]);
    if (chips.length >= 4) break;
  }
  for (const match of corpus.matchAll(/(?:PR\s*|pull\/|#)(\d{2,5})\b/gi)) {
    if (match[1] && chips.length < 5) addChip(`#${match[1]}`);
  }
  return chips;
}

/** The note a folded check-in keeps when its board item is answered. */
export const ANSWERED_ON_ITEM = "Answered on its board item.";

function questionOptions(item: DirectorItem) {
  // Cancel is also Close; it stays on the card only where it is one of the real answers.
  const shape = decisionShape(item);
  const cancelIsAnAnswer =
    shape === "allow" ||
    shape === "failed_run" ||
    shape === "rerun" ||
    shape === "question" ||
    shape === "approval";
  return answerChoices(item)
    .filter(
      (choice) => choice.decision !== "cancel" || cancelIsAnAnswer || choice.label !== "Cancel",
    )
    .map((choice, index) => {
      const [heading = "", ...detail] = choice.label.trim().split(/\s+[—–]\s+|\n/);
      const recommended = index === 0;
      const label = titleCaseLabel(
        calmText(heading.replace(/\(recommended\)\s*$/i, ""), `Option ${index + 1}`),
      );
      let next = "The agent runs again with your answer.";
      if (choice.needsNote) next = "Write your answer and the agent continues with it.";
      if (choice.decision === "cancel") next = "Close this work without running it again.";
      if (choice.hint) next = choice.hint;
      if (choice.decision === "approve") {
        next =
          item.questionKind === "allow" && !item.sourceClearedAt
            ? "Give the agent permission to continue."
            : "Mark this work as done.";
      }
      return {
        choice,
        label,
        recommended,
        description: calmText(detail.join("\n"), next),
        // A yes or no keeps Approve and Decline on the row; answering in words opens the sheet.
        inline: !(shape === "approval" && choice.needsNote),
      };
    });
}

export function CalmDecision(props: CalmDecisionProps) {
  return (
    <DecisionRow
      key={JSON.stringify([props.environmentId, props.kind, props.item.id])}
      {...props}
    />
  );
}

function DecisionRow({
  item,
  kind,
  environmentId,
  profiles,
  team,
  command,
  agentNames,
  onOpen,
  onWatch,
  onSheetClose,
  waiting,
  checkIns,
  focusNonce,
  onFocusConsumed,
  urgency,
  selected,
  onSelect,
  onActionComplete,
  keyboardAction,
}: CalmDecisionProps) {
  const [panel, setPanel] = useState<"details" | "reassign" | null>(
    onSheetClose ? "details" : null,
  );
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState("");
  const rowTrigger = useRef<HTMLButtonElement>(null);
  const sheetTitle = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const lastKeyboardNonce = useRef<number>(0);
  useEffect(() => {
    if (!focusNonce) return;
    setPanel("details");
    rowTrigger.current?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    onFocusConsumed?.();
  }, [focusNonce]);
  useEffect(() => {
    if (selected) rowTrigger.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const busy = command.pending?.endsWith(`:${item.id}`) === true;
  const agentId = item.laneAgentId ?? item.requestedByAgentId ?? null;
  const agent = agentId ? profiles.get(agentId) : undefined;
  const avatar = (size: number) =>
    agent ? (
      <AgentAvatar
        agent={{ ...agent, name: calmText(agent.name, "Agent") }}
        size={size}
        state={kind === "handling" ? "working" : "needsYou"}
      />
    ) : (
      <UserRound size={size} aria-hidden />
    );
  const { title, reason, ask } = itemDecisionCopy(item, kind, agentNames);
  const options = kind === "question" ? questionOptions(item) : [];
  // A question with no one-press answer: its button opens the answer box instead of sending.
  const answerInWords = options.some(({ choice }) => choice.needsNote);
  const rowOptions = options.filter((option) => option.inline);
  const hintId = useId();
  const reviewCheckIn = useAtomCommand(serverEnvironment.agentCheckInsReview, {
    reportFailure: false,
  });
  const primaryLabel = kind === "stopped" ? "Retry" : "Do It";

  function dismiss() {
    onSheetClose?.();
    setPanel(null);
    setReplying(false);
  }

  async function run(input: DirectorCommand, key: string, success: string, failure: string) {
    if (!(await command.run(input, { key: `${key}:${item.id}`, success, failure }))) return;
    setReply("");
    dismiss();
    onActionComplete?.();
    // A check-in folded into this item was answered with it; settle it so it does not come back
    // as its own card once the item stops waiting. One already reviewed elsewhere is fine.
    if (input._tag === "item.answer")
      for (const checkIn of checkIns ?? [])
        if (checkIn.checkInId)
          await reviewCheckIn({
            environmentId,
            input: { id: checkIn.checkInId, action: "dismiss", note: ANSWERED_ON_ITEM },
          });
  }

  function openAnswerBox() {
    setPanel("details");
    setReplying(true);
  }

  function answer(choice: Pick<AnswerChoice, "key" | "decision" | "note" | "needsNote">) {
    if (choice.needsNote) return openAnswerBox();
    return run(
      answerCommand(item.id, choice),
      `answer-${choice.key}`,
      choice.decision === "cancel" ? "Work closed" : "Sent your answer",
      "Could not save your answer",
    );
  }

  function start() {
    return kind === "stopped"
      ? run(
          { _tag: "item.retry", itemId: item.id },
          "retry",
          "The work will run again",
          "Could not retry it",
        )
      : run(
          { _tag: "item.dispatch", itemId: item.id },
          "dispatch",
          "Sent the work to the agent",
          "Could not start it",
        );
  }

  function putAway(key: string, message: string) {
    inboxPut(environmentId, "notNow", key);
    dismiss();
    onActionComplete?.();
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "success",
        title: message,
        actionProps: {
          children: "Undo",
          onClick: () => {
            inboxRemove(environmentId, "notNow", key);
            toastManager.close(toastId);
          },
        },
      }),
    );
  }

  function snooze() {
    putAway(directorNotNowKey(item.id), "Put aside for three days");
  }

  function closeItem() {
    if (kind === "stopped") putAway(directorClosedKey(item), "Removed from Inbox");
    else if (kind === "question") void answer({ key: "close", decision: "cancel" });
    else if (kind === "suggestion")
      void run(
        { _tag: "item.cancel", itemId: item.id },
        "cancel",
        "Suggestion closed",
        "Could not close it",
      );
  }

  function reassign(laneAgentId: string | null) {
    return run(
      { _tag: "item.reassign", itemId: item.id, laneAgentId },
      "reassign",
      laneAgentId ? "Handed to the new agent" : "The Director will pick an agent",
      "Could not reassign it",
    );
  }

  useEffect(() => {
    if (!keyboardAction || keyboardAction.nonce === lastKeyboardNonce.current) return;
    lastKeyboardNonce.current = keyboardAction.nonce;
    if (keyboardAction.kind === "preview") {
      returnFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setPanel("details");
      return;
    }
    if (keyboardAction.kind === "open") {
      setPanel("details");
      return;
    }
    if (keyboardAction.kind === "snooze") {
      if (kind !== "handling" && !busy) snooze();
      return;
    }
    if (keyboardAction.kind === "choice") {
      const idx = keyboardAction.choiceIndex ?? -1;
      if (kind === "question") {
        const option = options[idx];
        if (!option || busy) return;
        if (option.choice.needsNote) {
          setPanel("details");
          return;
        }
        void answer(option.choice);
      } else if (kind !== "handling" && idx === 0 && !busy) {
        void start();
      }
    }
  }, [keyboardAction]);

  const threadId = item.threadId;
  const threadActions = threadId && (
    <div className="calm-actions">
      {onOpen ? (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            dismiss();
            onOpen(threadId, agentId);
          }}
        >
          Open Thread
        </Button>
      ) : (
        <OpenThreadButton environmentId={environmentId} threadId={threadId} />
      )}
      {(item.state === "running" || item.state === "verifying") &&
        (onWatch ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              dismiss();
              onWatch(threadId);
            }}
          >
            Watch
          </Button>
        ) : (
          <ItemWatchButton environmentId={environmentId} threadId={threadId} />
        ))}
    </div>
  );
  const facts =
    panel === "details"
      ? item.spec
          .replace(/(?:`{3}|~{3})[\s\S]*?(?:`{3}|~{3}|$)/gu, "\n")
          .split(/\n+/)
          .map((line) => calmText(line, ""))
          .filter((line) => line && line !== ask)
      : [];
  const scopeChips = panel === "details" ? extractScopeChips(item) : [];
  return (
    <>
      {!onSheetClose && (
        <li
          className="calm-row"
          data-selected={selected ? "true" : undefined}
          onMouseEnter={onSelect}
        >
          <button
            type="button"
            ref={rowTrigger}
            className="calm-decision-trigger"
            aria-haspopup="dialog"
            onClick={() => {
              onSelect?.();
              setPanel("details");
            }}
          >
            {avatar(kind === "handling" ? 28 : 40)}
            <span className="calm-copy">
              <span className="calm-title-line">
                <strong>{title}</strong>
                {urgency?.label && (
                  <span className="calm-urgency-badge" data-urgency={urgency.reason ?? "urgent"}>
                    {urgency.label}
                  </span>
                )}
              </span>
              <small>{ask}</small>
              <ThreadContextSnippet
                threadTitle={item.threadTitle}
                latestAssistantPreview={item.latestAssistantPreview}
                calm
                compact
                dedupeAgainst={ask}
              />
            </span>
          </button>
          {waiting && <DecisionAge {...waiting} />}
          {threadActions}
          {kind !== "handling" && (
            <div className="calm-actions">
              {kind !== "question" ? (
                <Button size="sm" disabled={busy} onClick={() => void start()}>
                  {primaryLabel}
                </Button>
              ) : rowOptions.length >= 3 ? (
                <Button size="sm" aria-haspopup="dialog" onClick={() => setPanel("details")}>
                  Choose
                </Button>
              ) : (
                rowOptions.map(({ choice, label }, index) => {
                  const button = (
                    <Button
                      key={choice.key}
                      size="sm-multiline"
                      variant={index === 0 ? "default" : "outline"}
                      disabled={busy}
                      {...(choice.needsNote ? { "aria-haspopup": "dialog" as const } : {})}
                      {...(choice.hint ? { "aria-describedby": `${hintId}-${choice.key}` } : {})}
                      onClick={() => void answer(choice)}
                    >
                      {label}
                    </Button>
                  );
                  return choice.hint ? (
                    <span key={choice.key} className="calm-choice-with-hint">
                      {button}
                      <small id={`${hintId}-${choice.key}`}>{choice.hint}</small>
                    </span>
                  ) : (
                    button
                  );
                })
              )}
              <Menu>
                <MenuTrigger
                  render={<Button variant="ghost-muted" size="icon-sm" />}
                  aria-label="More Actions"
                >
                  <Ellipsis aria-hidden />
                </MenuTrigger>
                <MenuPopup align="end" data-wb-calm-overlay="menu">
                  <MenuItem disabled={busy} onClick={snooze}>
                    Not Now (3 Days)
                  </MenuItem>
                  {kind !== "stopped" && (
                    <MenuItem disabled={busy} onClick={() => setPanel("reassign")}>
                      Give to Another Agent
                    </MenuItem>
                  )}
                  <MenuItem onClick={() => setPanel("details")}>See the Details</MenuItem>
                  <MenuItem disabled={busy} onClick={closeItem}>
                    {kind === "question" ? "Close Without Answering" : "Close"}
                  </MenuItem>
                </MenuPopup>
              </Menu>
            </div>
          )}
        </li>
      )}
      <Sheet
        open={panel !== null}
        onOpenChange={(open) => {
          if (!open) dismiss();
        }}
      >
        <SheetPopup
          data-wb-calm-overlay="sheet"
          initialFocus={sheetTitle}
          finalFocus={() => {
            const target = returnFocus.current;
            returnFocus.current = null;
            return target?.isConnected && target !== document.body
              ? target
              : onSheetClose
                ? true
                : rowTrigger.current;
          }}
        >
          <div className="calm-decision-sheet">
            <SheetHeader>
              {avatar(56)}
              <SheetTitle ref={sheetTitle} tabIndex={-1}>
                {panel === "reassign" ? "Give to Another Agent" : title}
              </SheetTitle>
              <SheetDescription>{panel === "reassign" ? title : ask}</SheetDescription>
            </SheetHeader>
            <div className="calm-decision-body">
              {panel === "reassign" ? (
                <div className="calm-decision-options">
                  <Button
                    variant="outline"
                    disabled={busy || item.laneAgentId === null}
                    onClick={() => void reassign(null)}
                  >
                    Let the Director Pick
                  </Button>
                  {team
                    .filter((member) => member.id !== item.laneAgentId)
                    .map((member) => (
                      <Button
                        key={member.id}
                        variant="outline"
                        disabled={busy}
                        onClick={() => void reassign(member.id)}
                      >
                        {titleCaseLabel(calmText(member.name, "Team Member"))}
                      </Button>
                    ))}
                </div>
              ) : (
                panel === "details" && (
                  <>
                    <JobContext
                      item={item}
                      profiles={profiles}
                      environmentId={environmentId}
                      nowMs={waiting?.nowMs}
                    />
                    <ThreadContextSnippet
                      threadTitle={item.threadTitle}
                      latestAssistantPreview={item.latestAssistantPreview}
                      calm
                      dedupeAgainst={ask}
                    />
                    {threadActions}
                    {kind !== "handling" && (
                      <section>
                        <h3>Why It Is Waiting</h3>
                        <p>{reason}</p>
                        {scopeChips.length > 0 && (
                          <div className="calm-decision-chips" aria-label="Scope">
                            {scopeChips.map((chip) => (
                              <Badge key={chip} variant="outline" size="sm">
                                {chip}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </section>
                    )}
                    {checkIns && checkIns.length > 0 && (
                      <section>
                        <h3>From the Agent’s Check-In</h3>
                        {checkIns.map((checkIn) => (
                          <p key={checkIn.key}>
                            {calmText(
                              agentNames && checkIn.detail
                                ? nameAgents(checkIn.detail, agentNames)
                                : checkIn.detail,
                              "The agent asked about this item in its check-in.",
                            )}
                          </p>
                        ))}
                      </section>
                    )}
                    {facts.length > 0 && (
                      <section>
                        <h3>Good to Know</h3>
                        <ul>
                          {[...new Set(facts)].map((fact) => (
                            <li key={fact}>{fact}</li>
                          ))}
                        </ul>
                      </section>
                    )}
                    {kind !== "handling" && (
                      <>
                        <section>
                          <h3>Your Answer</h3>
                          <div className="calm-decision-options">
                            {kind === "question" ? (
                              options.map(({ choice, label, recommended, description }) => (
                                <button
                                  type="button"
                                  key={choice.key}
                                  className="calm-decision-option"
                                  disabled={busy}
                                  {...(choice.needsNote ? { "aria-expanded": replying } : {})}
                                  onClick={() => void answer(choice)}
                                >
                                  <span>
                                    <strong>{label}</strong>
                                    {recommended && <Badge variant="info">Recommended</Badge>}
                                  </span>
                                  <small>{description}</small>
                                </button>
                              ))
                            ) : (
                              <Button disabled={busy} onClick={() => void start()}>
                                {primaryLabel}
                              </Button>
                            )}
                          </div>
                        </section>
                        <div className="calm-decision-tools">
                          <Button variant="ghost-muted" size="sm" disabled={busy} onClick={snooze}>
                            Not Now (3 Days)
                          </Button>
                          {kind === "question" && canReply(item) && !answerInWords && (
                            <Button
                              variant="ghost-muted"
                              size="sm"
                              disabled={busy}
                              aria-expanded={replying}
                              onClick={() => setReplying(!replying)}
                            >
                              Reply With a Note
                            </Button>
                          )}
                          <Button
                            variant="ghost-muted"
                            size="sm"
                            aria-label={
                              kind === "question" ? "Close Without Answering" : "Close Item"
                            }
                            disabled={busy}
                            onClick={closeItem}
                          >
                            Close
                          </Button>
                        </div>
                        {replying && (
                          <form
                            className="calm-decision-reply"
                            onSubmit={(event) => {
                              event.preventDefault();
                              if (!busy && reply.trim())
                                void answer({
                                  key: "reply",
                                  decision: "retry",
                                  note: reply.trim(),
                                });
                            }}
                          >
                            <Textarea
                              aria-label={answerInWords ? "Your Answer" : "Your Note"}
                              autoFocus
                              value={reply}
                              maxLength={4000}
                              onChange={(event) => setReply(event.target.value)}
                            />
                            <Button size="sm" type="submit" disabled={busy || !reply.trim()}>
                              {answerInWords ? "Answer and Continue" : "Send"}
                            </Button>
                          </form>
                        )}
                      </>
                    )}
                    <TechnicalEvidence item={item} />
                  </>
                )
              )}
            </div>
          </div>
        </SheetPopup>
      </Sheet>
    </>
  );
}

function TechnicalEvidence({ item }: { item: DirectorItem }) {
  const detail = technicalDetail(item);
  const checks = new Set(
    evidenceChips(item).map((chip) => `${titleCaseLabel(chip.label)} · ${chip.title}`),
  );
  return (
    <details className="calm-decision-evidence">
      <summary>Evidence and Technical Details</summary>
      {calmText(item.title, "") !== item.title.trim() && <pre>{item.title}</pre>}
      {detail && <pre>{detail}</pre>}
      {!detail && item.question && calmText(item.question, "") !== item.question.trim() && (
        <pre>{item.question}</pre>
      )}
      {item.spec && <pre>{item.spec}</pre>}
      {item.questionChoices?.some((choice) => !calmText(choice, "")) && (
        <pre>
          {item.questionChoices.map((choice, index) => `${index + 1}. ${choice}`).join("\n")}
        </pre>
      )}
      {[...checks].map((check) => (
        <p key={check}>{check}</p>
      ))}
      <p>Cost · {formatUsd(item.costUsd + (item.liveRun?.costUsd ?? 0))}</p>
      <p>
        Attempts · {item.attempts} of {item.maxAttempts}
      </p>
    </details>
  );
}
