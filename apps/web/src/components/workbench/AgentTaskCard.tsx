import {
  type AgentTaskItem,
  type EnvironmentId,
  type ThreadId,
  type UserInputQuestion,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { checkRedirectNote } from "@t3tools/client-runtime/operations/agent-check-ins";
import { Bot, CalendarClock, Crown, ExternalLink, Inbox, MessageSquare } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";

import { newMessageId } from "../../lib/utils";
import {
  buildPendingUserInputAnswers,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import { buildPlanImplementationPrompt, proposedPlanTitle } from "../../proposedPlan";
import { findLatestProposedPlan } from "../../session-logic";
import { readThreadShell, useThreadProjection } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatElapsedDurationLabel, formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { AgentAvatar } from "./AgentAvatar";
import { WatchButton } from "./AgentWatch";
import { ScheduledRunHistory } from "./ScheduledRunHistory";
import { useAgentTaskActions } from "./agentTaskActions";
import { useNotNow } from "./useNotNow";
import { plainTaskProblem } from "./agents/needsTriage";
import { calmText, decisionAge, titleCaseLabel } from "./agents/calmInbox.logic";
import {
  CLOSED_BY_OWNER,
  RETRY_MESSAGE,
  TASK_NEED_LABEL,
  agentName,
  approveDecision,
  closeTarget,
  firstSentences,
  notNowKey,
  scheduledWhen,
  stopTarget,
  taskCardActions,
} from "./agentTasks.logic";
import { useWorkbenchStartTurn } from "./useWorkbenchStartTurn";
import type { AgentProfile } from "./workbenchPreferences";

export type OpenTarget = { readonly environmentId: string; readonly threadId: string };

const SOURCE_ICON = {
  thread: MessageSquare,
  helper: Bot,
  "check-in": Inbox,
  director: Crown,
  schedule: CalendarClock,
} as const;

interface CardContext {
  readonly environmentId: EnvironmentId;
  readonly item: AgentTaskItem;
  /** Records the card's result and, for Needs you, takes it off the list. */
  readonly onDone: (result: string) => void;
  readonly onError: (message: string) => void;
}

const failed = (result: { readonly _tag: string }) => result._tag === "Failure";

/** The thread settings a message from a card is sent with, as the composer would send it. */
function turnSettings(environmentId: EnvironmentId, threadId: string) {
  const shell = readThreadShell(scopeThreadRef(environmentId, threadId as ThreadId));
  if (!shell) return null;
  return {
    modelSelection: shell.modelSelection,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
  };
}

/**
 * One task as a card: who it is for, what it is, and the buttons that answer it in place. The
 * same card shows in Tasks and in Main's chat. Every action goes through the path the thread's own
 * controls use: the approval and question responders, the check-in review, the composer's send,
 * the Stop button's interrupt.
 */
export function AgentTaskCard({
  environmentId,
  item,
  agent,
  nowMs,
  result,
  isPutOff = false,
  calm = false,
  onOpen,
}: {
  environmentId: EnvironmentId;
  item: AgentTaskItem;
  agent: AgentProfile | undefined;
  nowMs: number;
  /** Set once the owner acted: the card shows what happened instead of its buttons. */
  result?: string | null;
  /** Already put off with Not now; Bring back, beside it, is the way out. */
  isPutOff?: boolean;
  /** Today's compact decisions keep tool output in a separate technical disclosure. */
  calm?: boolean;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
}) {
  const recordHandled = useAgentTaskActions((state) => state.recordHandled);
  const { putOff } = useNotNow(environmentId);
  const [error, setError] = useState<string | null>(null);
  const actions = result
    ? []
    : taskCardActions(item).filter((action) => !(isPutOff && action === "not-now"));
  const context: CardContext = {
    environmentId,
    item,
    onDone: (text) => {
      setError(null);
      recordHandled({ environmentId, item, result: text, at: new Date().toISOString() });
    },
    onError: setError,
  };
  const Icon = SOURCE_ICON[item.source];
  const when =
    item.section === "scheduled"
      ? scheduledWhen(item, new Date(nowMs)).when
      : item.pausedForLimit
        ? "Paused"
        : item.section === "working" && item.startedAt
          ? `Running for ${formatElapsedDurationLabel(item.startedAt, nowMs)}`
          : item.updatedAt
            ? formatRelativeTimeLabel(item.updatedAt)
            : null;
  const cadence =
    item.section === "scheduled" ? scheduledWhen(item, new Date(nowMs)).cadence : null;
  const open = item.threadId
    ? () => onOpen({ environmentId, threadId: item.threadId! }, item.agentId)
    : null;
  // A helper works in its own conversation; that is where its browser tab and terminal are.
  const watchThreadId = item.helper ? item.helper.childThreadId : item.threadId;
  const title = calm ? titleCaseLabel(calmText(item.title, "Agent Request")) : item.title;
  return (
    <article
      className={calm ? "grid gap-2" : undefined}
      data-wb-task-card={calm ? undefined : ""}
      data-wb-task-section={item.section}
      data-wb-task-handled={result ? "" : undefined}
      aria-label={`${title}${item.need ? `, ${TASK_NEED_LABEL[item.need]}` : ""}`}
    >
      <div data-wb-task-card-head="">
        {agent ? (
          <AgentAvatar
            agent={calm ? { ...agent, name: calmText(agent.name, "Agent") } : agent}
            size={32}
            state={calm ? "needsYou" : undefined}
          />
        ) : (
          <span data-wb-task-avatar="">
            <Icon size={16} aria-hidden />
          </span>
        )}
        <span data-wb-board-text="">
          <strong>{title}</strong>
          <small>
            {calm
              ? calmText(agent?.name ?? item.ownerLabel, "Agent")
              : agent
                ? agentName(agent.name)
                : (item.ownerLabel ?? (item.agentId ? "Unknown agent" : "Thread"))}
            {when ? ` · ${when}` : ""}
            {cadence ? ` · ${cadence}` : ""}
          </small>
        </span>
        {item.need && !result && (
          <span data-wb-board-badge="">
            {calm ? titleCaseLabel(TASK_NEED_LABEL[item.need]) : TASK_NEED_LABEL[item.need]}
          </span>
        )}
        {result && (
          <span data-wb-task-result="" role="status">
            {result}
          </span>
        )}
      </div>
      {item.detail && (
        <p data-wb-task-detail="">
          {calm
            ? calmText(item.detail, "The agent is waiting for your decision.")
            : item.need === "failed" || item.need === "uncertain"
              ? plainTaskProblem(item.detail)
              : item.detail}
        </p>
      )}
      {!result && <RequestBody item={item} calm={calm} />}
      {item.section === "scheduled" && item.schedule?.taskId && (
        <ScheduledRunHistory
          environmentId={environmentId}
          taskId={item.schedule.taskId}
          onOpen={(threadId) => onOpen({ environmentId, threadId }, item.agentId)}
        />
      )}
      {item.pullRequest && (
        <p data-wb-task-pr="">
          <span>
            PR #{item.pullRequest.number} · Updated{" "}
            {formatRelativeTimeLabel(item.pullRequest.updatedAt)}
          </span>
          <a href={item.pullRequest.url} target="_blank" rel="noreferrer">
            <ExternalLink size={13} aria-hidden />
            Open PR #{item.pullRequest.number}
          </a>
        </p>
      )}
      {actions.includes("answer") && <AnswerForm {...context} calm={calm} />}
      {actions.includes("approve-plan") && (
        <PlanPreview environmentId={environmentId} item={item} calm={calm} />
      )}
      {actions.includes("review-check-in") && <CheckInActions {...context} calm={calm} />}
      {actions.includes("review-check-in") && item.earlierAsks && item.earlierAsks.length > 0 && (
        <EarlierAsks
          environmentId={environmentId}
          asks={item.earlierAsks}
          total={item.earlierAsksTotal ?? item.earlierAsks.length}
          nowMs={nowMs}
          calm={calm}
        />
      )}
      {error && (
        <p role="alert" data-wb-task-error="">
          {error}
        </p>
      )}
      {actions.length > 0 && (
        <div data-wb-task-actions="">
          {actions.includes("approve") && <ApproveButton {...context} />}
          {actions.includes("approve-plan") && <ApprovePlanButton {...context} />}
          {actions.includes("retry") && <RetryButton {...context} />}
          {actions.includes("stop") && <StopButton {...context} />}
          {actions.includes("mark-complete") && <CompletionButton {...context} action="complete" />}
          {actions.includes("reopen") && <CompletionButton {...context} action="reopen" />}
          {actions.includes("not-now") && (
            <Button variant="ghost" size="sm" onClick={() => putOff(notNowKey(item))}>
              Not Now
            </Button>
          )}
          {actions.includes("close") && <CloseButton {...context} putOff={putOff} />}
          {item.section === "working" && watchThreadId && (
            <WatchButton
              environmentId={environmentId}
              threadId={watchThreadId}
              title={item.title}
            />
          )}
          {actions.includes("open") && open && (
            <Button variant="ghost" size="sm" onClick={open}>
              Open
            </Button>
          )}
          {item.section === "working" && item.source === "helper" && !stopTarget(item) && (
            <small data-wb-task-hint="">Stops with the conversation it helps</small>
          )}
        </div>
      )}
    </article>
  );
}

/** The exact command, the files a change touches, or why it must be answered in the thread. */
function RequestBody({ item, calm }: { item: AgentTaskItem; calm: boolean }) {
  const request = item.request;
  if (!request || item.section !== "needs-you") return null;
  if (!request.respondable)
    return <p data-wb-task-hint="">This one needs an answer in its thread. Open it to respond.</p>;
  if (item.need !== "approval") return null;
  if (calm)
    return (
      <p data-wb-task-hint="">
        Review the requested permission in Technical Details before approving.
      </p>
    );
  return (
    <div data-wb-task-request="">
      {request.appName && <small>{request.appName} asks to:</small>}
      {request.detail && <pre data-wb-task-command="">{request.detail}</pre>}
      {request.files && request.files.length > 0 && (
        <ul data-wb-task-files="" aria-label="Files in this change">
          {request.files.map((file) => (
            <li key={file.name}>
              <code>{file.name}</code>
              {file.additions !== undefined || file.deletions !== undefined ? (
                <span>
                  {" "}
                  +{file.additions ?? 0} −{file.deletions ?? 0}
                </span>
              ) : null}
            </li>
          ))}
          {request.moreFiles ? <li>and {request.moreFiles} more</li> : null}
        </ul>
      )}
      {!request.detail && !request.files?.length && (
        <small>The agent asks for {request.kind.replaceAll("-", " ")} permission.</small>
      )}
      {approveDecision(request) === null && (
        <small>This provider offers its own choices. Open the thread to pick one.</small>
      )}
    </div>
  );
}

function ApproveButton({ environmentId, item, onDone, onError }: CardContext) {
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const request = item.request!;
  return (
    <Button
      size="sm"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const result = await respond({
          environmentId,
          input: {
            threadId: item.threadId as ThreadId,
            requestId: request.id,
            decision: approveDecision(request)!,
          },
        });
        setBusy(false);
        if (failed(result)) onError("Could not approve. It may have been answered already.");
        else onDone("Approved");
      }}
    >
      {busy ? "Approving…" : "Approve"}
    </Button>
  );
}

/**
 * Close: takes the card off for good. A question or approval is cancelled in its thread with the
 * note "Closed by Owner", a sign-in is dismissed and a spend or secret ask denied, and anything else
 * (a check-in, a plan, a stopped run) is put away like Not Now.
 */
function CloseButton({
  environmentId,
  item,
  onDone,
  onError,
  putOff,
}: CardContext & { readonly putOff: (key: string) => void }) {
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const dismiss = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const answerAccess = useAtomCommand(serverEnvironment.agentApprovalsAnswer, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const target = closeTarget(item);
  const close = async () => {
    if (target.kind === "put-away") {
      putOff(target.key);
      return;
    }
    setBusy(true);
    const result =
      target.kind === "request"
        ? item.request?.kind === "user_input"
          ? await dismiss({
              environmentId,
              input: {
                threadId: target.threadId as ThreadId,
                requestId: target.requestId,
                reason: CLOSED_BY_OWNER,
              },
            })
          : await respond({
              environmentId,
              input: {
                threadId: target.threadId as ThreadId,
                requestId: target.requestId,
                decision: "cancel",
                reason: CLOSED_BY_OWNER,
              },
            })
        : await answerAccess({
            environmentId,
            input:
              target.access === "sign-in"
                ? { _tag: "sign_in", id: target.requestId, decision: "dismiss" }
                : target.access === "spend"
                  ? { _tag: "spend", id: target.requestId, decision: "deny" }
                  : { _tag: "secret_use", id: target.requestId, decision: "deny" },
          });
    setBusy(false);
    if (failed(result)) onError("Could not close it. It may have been answered already.");
    else onDone("Closed");
  };
  return (
    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void close()}>
      {busy ? "Closing…" : "Close"}
    </Button>
  );
}

function questionsOf(item: AgentTaskItem): UserInputQuestion[] {
  return (item.request?.questions ?? []).map((question) => ({
    ...question,
    multiSelect: question.multiSelect ?? false,
  })) as UserInputQuestion[];
}

function AnswerForm({
  environmentId,
  item,
  onDone,
  onError,
  calm = false,
}: CardContext & { calm?: boolean }) {
  const respond = useAtomCommand(threadEnvironment.respondToUserInput, { reportFailure: false });
  const questions = useMemo(() => questionsOf(item), [item]);
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const [busy, setBusy] = useState(false);
  const formId = useId();
  const answers = buildPendingUserInputAnswers(questions, drafts);
  return (
    <form
      data-wb-task-answer=""
      onSubmit={async (event) => {
        event.preventDefault();
        if (!answers) return;
        setBusy(true);
        const result = await respond({
          environmentId,
          input: {
            threadId: item.threadId as ThreadId,
            requestId: item.request!.id,
            answers,
          },
        });
        setBusy(false);
        if (failed(result))
          onError("Could not send your answer. It may have been answered already.");
        else onDone("Answered");
      }}
    >
      {questions.map((question, index) => {
        const draft = drafts[question.id];
        const inputId = `${formId}-${index}`;
        return (
          <fieldset key={question.id} data-wb-task-question="">
            <legend>
              {calm ? calmText(question.question, "What should the agent do?") : question.question}
            </legend>
            {question.options.length > 0 && (
              <div
                data-wb-task-options=""
                role="group"
                aria-label={
                  calm ? titleCaseLabel(calmText(question.header, "Choices")) : question.header
                }
              >
                {question.options.map((option, optionIndex) => {
                  const value = option.value ?? option.label;
                  const chosen = draft?.selectedOptionValues?.includes(value) ?? false;
                  return (
                    <Button
                      key={value}
                      type="button"
                      variant={chosen ? "default" : "outline"}
                      size="sm"
                      aria-pressed={chosen}
                      title={calm ? calmText(option.description, "") : option.description}
                      onClick={() =>
                        setDrafts((current) => ({
                          ...current,
                          [question.id]: togglePendingUserInputOptionSelection(
                            question,
                            current[question.id],
                            value,
                          ),
                        }))
                      }
                    >
                      {calm
                        ? titleCaseLabel(calmText(option.label, `Option ${optionIndex + 1}`))
                        : option.label}
                    </Button>
                  );
                })}
              </div>
            )}
            {(question.options.length === 0 || question.allowCustomAnswer !== false) && (
              <>
                <label htmlFor={inputId} className="sr-only">
                  {calm
                    ? question.options.length > 0
                      ? "Or Type Your Own Answer"
                      : "Your Answer"
                    : question.options.length > 0
                      ? "Or type your own answer"
                      : "Your answer"}
                </label>
                <Textarea
                  id={inputId}
                  rows={2}
                  placeholder={
                    question.options.length > 0 ? "Or type your own answer" : "Type your answer"
                  }
                  value={draft?.customAnswer ?? ""}
                  onChange={(event) =>
                    setDrafts((current) => ({
                      ...current,
                      [question.id]: { customAnswer: event.target.value },
                    }))
                  }
                />
              </>
            )}
          </fieldset>
        );
      })}
      <div data-wb-task-actions="">
        <Button type="submit" size="sm" disabled={busy || answers === null}>
          {busy ? "Sending…" : calm ? "Send Answer" : "Send answer"}
        </Button>
      </div>
    </form>
  );
}

/** The plan's title and opening lines, read from the thread while the card is on screen. */
function usePlan(environmentId: EnvironmentId, threadId: string) {
  const projection = useThreadProjection(scopeThreadRef(environmentId, threadId as ThreadId));
  return useMemo(() => {
    const value = projection?.projection ?? null;
    if (!value) return null;
    const plan = findLatestProposedPlan(value, value.runs.at(-1)?.id ?? null);
    return plan?.status === "active" ? plan : null;
  }, [projection]);
}

function PlanPreview({
  environmentId,
  item,
  calm,
}: {
  environmentId: EnvironmentId;
  item: AgentTaskItem;
  calm: boolean;
}) {
  const plan = usePlan(environmentId, item.threadId!);
  if (!plan) return <p data-wb-task-hint="">Loading the plan…</p>;
  const title = proposedPlanTitle(plan.planMarkdown);
  // The plan's opening, cut to a couple of sentences; Open shows all of it.
  const body = plan.planMarkdown
    .split(/\r?\n/)
    .filter((line) => line.trim() && !/^\s{0,3}#/.test(line))
    .join(" ");
  const preview = body ? firstSentences(body, 2, 280) : null;
  return (
    <div data-wb-task-request="">
      {title && <strong>{calm ? titleCaseLabel(calmText(title, "Proposed Plan")) : title}</strong>}
      {preview && (
        <small data-wb-task-plan-preview="">
          {calm ? calmText(preview, "Open the thread to read the proposed plan.") : preview}
        </small>
      )}
    </div>
  );
}

function ApprovePlanButton({ environmentId, item, onDone, onError }: CardContext) {
  const startTurn = useWorkbenchStartTurn();
  const setInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const plan = usePlan(environmentId, item.threadId!);
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      disabled={busy || plan === null}
      onClick={async () => {
        const settings = turnSettings(environmentId, item.threadId!);
        if (!plan || !settings) return onError("Open the thread to approve this plan.");
        setBusy(true);
        // As the composer's Implement button does: leave plan mode first, so the agent can make
        // the changes, then send the plan as the next message.
        const leftPlanMode = await setInteractionMode({
          environmentId,
          input: {
            threadId: item.threadId as ThreadId,
            interactionMode: "default",
            createdAt: new Date().toISOString(),
          },
        });
        if (failed(leftPlanMode)) {
          setBusy(false);
          return onError("Could not start the plan. Open the thread to try again.");
        }
        const result = await startTurn({
          environmentId,
          input: {
            threadId: item.threadId as ThreadId,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: buildPlanImplementationPrompt(plan.planMarkdown),
              attachments: [],
            },
            modelSelection: settings.modelSelection,
            runtimeMode: settings.runtimeMode,
            interactionMode: "default",
            sourceProposedPlan: { threadId: item.threadId as ThreadId, planId: plan.id },
          },
        });
        setBusy(false);
        if (failed(result)) onError("Could not start the plan. Open the thread to try again.");
        else onDone("Plan approved");
      }}
    >
      {busy ? "Starting…" : "Approve plan"}
    </Button>
  );
}

function RetryButton({ environmentId, item, onDone, onError }: CardContext) {
  const startTurn = useWorkbenchStartTurn();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      title={`Sends "${RETRY_MESSAGE}" to the thread`}
      onClick={async () => {
        const settings = turnSettings(environmentId, item.threadId!);
        if (!settings) return onError("Open the thread to try again.");
        setBusy(true);
        const result = await startTurn({
          environmentId,
          input: {
            threadId: item.threadId as ThreadId,
            message: {
              messageId: newMessageId(),
              role: "user",
              text: RETRY_MESSAGE,
              attachments: [],
            },
            ...settings,
          },
        });
        setBusy(false);
        if (failed(result)) onError("Could not send the retry. Open the thread to try again.");
        else onDone("Asked to try again");
      }}
    >
      {busy ? "Sending…" : "Retry"}
    </Button>
  );
}

function StopButton({ environmentId, item, onDone, onError }: CardContext) {
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const target = stopTarget(item)!;
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      aria-label={`Stop ${item.title}`}
      onClick={async () => {
        setBusy(true);
        // Interrupts the run only; nothing is deleted, and a worktree with changes stays.
        const result = await interrupt({ environmentId, input: { threadId: target as ThreadId } });
        setBusy(false);
        if (failed(result)) onError("Could not stop it. Open the thread to stop it there.");
        else onDone("Stopped");
      }}
    >
      {busy ? "Stopping…" : "Stop"}
    </Button>
  );
}

function CompletionButton({
  environmentId,
  item,
  onDone,
  onError,
  action,
}: CardContext & { action: "complete" | "reopen" }) {
  const complete = useAtomCommand(serverEnvironment.agentTasksComplete, { reportFailure: false });
  const reopen = useAtomCommand(serverEnvironment.agentTasksReopen, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const completion = item.completion!;
  return (
    <Button
      size="sm"
      variant={action === "complete" ? "default" : "outline"}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        const input = { kind: completion.kind, id: completion.id };
        const result = await (action === "complete"
          ? complete({ environmentId, input })
          : reopen({ environmentId, input }));
        setBusy(false);
        if (failed(result)) onError("Could not save that. Try again.");
        else onDone(action === "complete" ? "Marked complete" : "Reopened");
      }}
    >
      {action === "complete" ? "Mark complete" : "Reopen"}
    </Button>
  );
}

/**
 * Older pending asks from the same goal, folded under the newest. Reviewing the newest leaves
 * them pending; only Dismiss Earlier Asks marks them reviewed.
 */
function EarlierAsks({
  environmentId,
  asks,
  total,
  nowMs,
  calm,
}: {
  environmentId: EnvironmentId;
  asks: NonNullable<AgentTaskItem["earlierAsks"]>;
  /** How many the goal has in all; the server sends at most 10. */
  total: number;
  nowMs: number;
  calm: boolean;
}) {
  const review = useAtomCommand(serverEnvironment.agentCheckInsReview, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const left = asks.filter((ask) => !dismissed.has(ask.checkInId));
  if (left.length === 0)
    return (
      <p data-wb-task-result="" role="status">
        Earlier Asks Dismissed
      </p>
    );
  const dismissAll = async () => {
    setBusy(true);
    setError(null);
    const done = new Set(dismissed);
    for (const ask of left) {
      const result = await review({
        environmentId,
        input: { id: ask.checkInId, action: "dismiss" },
      });
      if (!failed(result)) done.add(ask.checkInId);
    }
    setDismissed(done);
    setBusy(false);
    if (asks.some((ask) => !done.has(ask.checkInId)))
      setError("Some earlier asks could not be dismissed. They may have been reviewed already.");
  };
  return (
    <details data-wb-earlier-asks="">
      <summary>
        Earlier Asks From This Agent (
        {total > asks.length
          ? `${left.length} of ${total - (asks.length - left.length)}`
          : left.length}
        )
      </summary>
      <ul>
        {left.map((ask) => (
          <li key={ask.checkInId}>
            <p>{calm ? calmText(ask.detail, "An earlier request.") : ask.detail}</p>
            <time dateTime={ask.createdAt}>{decisionAge(ask.createdAt, nowMs) ?? ""}</time>
          </li>
        ))}
      </ul>
      {error && <p role="alert">{error}</p>}
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void dismissAll()}>
        {busy ? "Dismissing…" : "Dismiss Earlier Asks"}
      </Button>
    </details>
  );
}

function CheckInActions({
  environmentId,
  item,
  onDone,
  onError,
  calm = false,
}: CardContext & { calm?: boolean }) {
  const review = useAtomCommand(serverEnvironment.agentCheckInsReview, { reportFailure: false });
  const [busy, setBusy] = useState<string | null>(null);
  const [redirecting, setRedirecting] = useState(false);
  const [note, setNote] = useState("");
  const noteId = useId();
  const submit = async (action: "approve" | "redirect" | "dismiss", text?: string) => {
    setBusy(action);
    const result = await review({
      environmentId,
      input: { id: item.checkInId!, action, ...(text ? { note: text } : {}) },
    });
    setBusy(null);
    if (failed(result)) onError("Could not save your review. It may have been reviewed already.");
    else
      onDone(
        action === "approve" ? "Approved" : action === "redirect" ? "Redirected" : "Dismissed",
      );
  };
  const buttons: ReactNode = (
    <div data-wb-task-actions="">
      <Button size="sm" disabled={busy !== null} onClick={() => void submit("approve")}>
        {busy === "approve" ? "Approving…" : "Approve"}
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={busy !== null}
        aria-expanded={redirecting}
        onClick={() => setRedirecting((value) => !value)}
      >
        Redirect
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy !== null}
        onClick={() => void submit("dismiss")}
      >
        {busy === "dismiss" ? "Dismissing…" : "Dismiss"}
      </Button>
    </div>
  );
  return (
    <>
      {buttons}
      {redirecting && (
        <form
          data-wb-task-answer=""
          onSubmit={(event) => {
            event.preventDefault();
            const checked = checkRedirectNote(note);
            if (!checked.ok) return onError("Write what the agent should do instead.");
            void submit("redirect", checked.note);
          }}
        >
          <label htmlFor={noteId}>What should the agent do instead?</label>
          <Textarea
            id={noteId}
            rows={3}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <div data-wb-task-actions="">
            <Button type="submit" size="sm" disabled={busy !== null}>
              {busy === "redirect" ? "Sending…" : calm ? "Send Redirect" : "Send redirect"}
            </Button>
          </div>
        </form>
      )}
    </>
  );
}
