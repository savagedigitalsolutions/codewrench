import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  containsCardNumber,
  paymentDataMessage,
  type AgentApproval,
  type AgentApprovalAnswerInput,
  type EnvironmentId,
  type SignInApproval,
  type SpendApproval,
  type AgentSecretUseApproval,
  PreviewTabId,
  ThreadId,
  SHARED_BROWSER_AGENT_ID,
} from "@t3tools/contracts";
import { CreditCard, ExternalLink, KeyRound, LogIn, Monitor } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";

import { useAgentTasksSupport } from "../../hooks/useAgentTasksSupport";
import { useNowMinute } from "../../hooks/useNowMinute";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { useSecretPromptStore } from "./secretPromptStore";
import { ThreadContextSnippet } from "./ThreadContextSnippet";
import { useOpenAgentView } from "./AgentWatch";
import { useThreadPanelSurfaceStore } from "../preview/threadPanelSurfaceStore";
import { expiresIn, formatSpendAmount } from "./agentAccounts.logic";
import { calmText, titleCaseLabel } from "./agents/calmInbox.logic";

const NO_APPROVALS: ReadonlyArray<AgentApproval> = [];

/** The waiting approval cards on one environment, live. Null environment holds no subscription. */
export function useAgentApprovals(environmentId: EnvironmentId | null, connected: boolean) {
  // An older server has no approvals to send; asking it only fails.
  const supported = useAgentTasksSupport(environmentId) === "supported";
  const query = useEnvironmentQuery(
    environmentId && connected && supported
      ? serverEnvironment.agentApprovalsLive({ environmentId, input: {} })
      : null,
  );
  return {
    approvals: query.data?.approvals ?? NO_APPROVALS,
    /** Changes with every list the server sends. */
    updatedAt: query.dataUpdatedAt,
    error: query.error,
  };
}

const linkHost = (link: string): string => {
  try {
    return new URL(link).host;
  } catch {
    return link;
  }
};

/** What went wrong, in fixed words; never the server's text. */
function answerError(error: unknown): string {
  const reason =
    typeof error === "object" && error !== null && "reason" in error
      ? String((error as { reason: unknown }).reason)
      : "";
  switch (reason) {
    case "expired":
    case "request_expired":
      return "This request ran out before you answered. The agent can ask again.";
    case "resolved":
    case "request_resolved":
      return "This was already answered, perhaps on another device.";
    case "not_found":
    case "request_not_found":
    case "secret_not_found":
      return "This request no longer exists.";
    case "card_data":
      return paymentDataMessage("card_number");
    default:
      return "Could not save your answer. Try again.";
  }
}

/**
 * Done on a sign-in, for the browser panel. The answer path is the card's: the server closes the
 * card and tells the agent, and the list that follows takes the card away everywhere.
 */
export function useSignInDone(environmentId: EnvironmentId) {
  const answer = useAtomCommand(serverEnvironment.agentApprovalsAnswer, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const done = useCallback(
    async (id: string) => {
      setBusy(true);
      setError(null);
      const outcome = await answer({
        environmentId,
        input: { _tag: "sign_in", id, decision: "done" },
      });
      setBusy(false);
      if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
        setError(answerError(squashAtomCommandFailure(outcome)));
      }
    },
    [answer, environmentId],
  );
  return { done, busy, error };
}

export function OpenThreadButton({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: string;
}) {
  const open = useOpenAgentView();
  const alreadyOpen = useSecretPromptStore(
    (state) => state.host?.environmentId === environmentId && state.host.threadId === threadId,
  );
  if (alreadyOpen) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={() => open(environmentId, threadId, { kind: "thread" })}
    >
      Open Thread
    </Button>
  );
}

type Answer = (input: AgentApprovalAnswerInput, result: string) => Promise<void>;

function CardShell({
  label,
  icon,
  title,
  meta,
  children,
  result,
  calm = false,
}: {
  label: string;
  icon: React.ReactNode;
  title: React.ReactNode;
  meta: string;
  children?: React.ReactNode;
  result: string | null;
  calm?: boolean;
}) {
  return (
    <article
      className={calm ? "grid gap-2" : undefined}
      data-wb-task-card={calm ? undefined : ""}
      data-wb-approval-card=""
      data-wb-task-handled={result ? "" : undefined}
      aria-label={label}
    >
      <div data-wb-task-card-head="">
        <span data-wb-task-avatar="">{icon}</span>
        <span data-wb-board-text="">
          <strong>{title}</strong>
          <small>{calm ? titleCaseLabel(meta) : meta}</small>
        </span>
        {result ? (
          <span data-wb-task-result="" role="status">
            {result}
          </span>
        ) : (
          <span data-wb-board-badge="">{calm ? "Needs Your OK" : "Needs your OK"}</span>
        )}
      </div>
      {children}
    </article>
  );
}

function SecretUseCard({
  openThread,
  approval,
  nowMs,
  result,
  busy,
  onAnswer,
  calm,
}: {
  openThread: React.ReactNode;
  approval: AgentSecretUseApproval;
  nowMs: number;
  result: string | null;
  busy: boolean;
  onAnswer: Answer;
  calm: boolean;
}) {
  const answer = (decision: "allow_once" | "allow_task" | "deny", text: string) =>
    void onAnswer({ _tag: "secret_use", id: approval.id, decision }, text);
  return (
    <CardShell
      label={`${approval.agentLabel} wants to use ${approval.secretName}`}
      icon={<KeyRound size={16} aria-hidden />}
      title={
        <>
          {approval.agentLabel} wants to use <code>{approval.secretName}</code>
        </>
      }
      meta={result ? "Key" : `Key · ${expiresIn(approval.expiresAt, nowMs)}`}
      result={result}
      calm={calm}
    >
      <p data-wb-task-detail="">
        {approval.purpose ? (
          <>
            To <q>{approval.purpose}</q>
          </>
        ) : (
          "It did not say what for."
        )}
      </p>
      <ThreadContextSnippet
        threadTitle={approval.threadTitle}
        latestAssistantPreview={approval.latestAssistantPreview}
        calm={calm}
        dedupeAgainst={approval.purpose}
      />
      {openThread}
      {!result && (
        <div data-wb-task-actions="">
          <Button size="sm" disabled={busy} onClick={() => answer("allow_once", "Allowed Once")}>
            Allow Once
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => answer("allow_task", "Allowed for This Task")}
          >
            Allow for This Task
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => answer("deny", "Denied")}
          >
            Deny
          </Button>
        </div>
      )}
    </CardShell>
  );
}

function SpendCard({
  openThread,
  approval,
  nowMs,
  result,
  busy,
  onAnswer,
  onError,
  calm,
}: {
  openThread: React.ReactNode;
  approval: SpendApproval;
  nowMs: number;
  result: string | null;
  busy: boolean;
  onAnswer: Answer;
  onError: (message: string) => void;
  calm: boolean;
}) {
  const [noting, setNoting] = useState(false);
  const [note, setNote] = useState("");
  const noteId = useId();
  const formattedAmount = formatSpendAmount(approval.amount, approval.currency);
  const amount = calm ? calmText(formattedAmount, "the requested amount") : formattedAmount;
  const answer = (decision: "approve" | "deny") => {
    const trimmed = note.trim();
    if (containsCardNumber(trimmed)) return onError(paymentDataMessage("card_number"));
    void onAnswer(
      {
        _tag: "spend",
        id: approval.id,
        decision,
        ...(trimmed ? { note: trimmed } : {}),
      },
      decision === "approve" ? "Approved" : calm ? "Declined" : "Not Now",
    );
  };
  return (
    <CardShell
      label={`${approval.agentLabel} asks to spend ${amount}`}
      icon={<CreditCard size={16} aria-hidden />}
      title={`${approval.agentLabel} asks to spend ${amount}`}
      meta={result ? "Spend" : `Spend · ${expiresIn(approval.expiresAt, nowMs)}`}
      result={result}
      calm={calm}
    >
      <dl data-wb-approval-facts="">
        <div>
          <dt>Payee</dt>
          <dd>{approval.payee}</dd>
        </div>
        <div>
          <dt>For</dt>
          <dd>{approval.purpose}</dd>
        </div>
        {approval.link && (
          <div>
            <dt>Link</dt>
            <dd>
              <a href={approval.link} target="_blank" rel="noreferrer noopener">
                <ExternalLink size={13} aria-hidden />
                {linkHost(approval.link)}
              </a>
            </dd>
          </div>
        )}
      </dl>
      <ThreadContextSnippet
        threadTitle={approval.threadTitle}
        latestAssistantPreview={approval.latestAssistantPreview}
        calm={calm}
        dedupeAgainst={approval.purpose}
      />
      <p data-wb-task-hint="">
        Approving records your yes and tells the agent. CodeWrench never pays and never stores card
        numbers.
      </p>
      {!result && noting && (
        <div data-wb-task-answer="">
          <label htmlFor={noteId}>
            {calm ? "A Note for the Agent (Optional)" : "A note for the agent (optional)"}
          </label>
          <Textarea
            id={noteId}
            rows={2}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>
      )}
      {openThread}
      {!result && (
        <div data-wb-task-actions="">
          <Button size="sm" disabled={busy} onClick={() => answer("approve")}>
            Approve
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => answer("deny")}>
            {/* The panel around a calm card has its own Not Now, which only puts it aside. */}
            {calm ? "Decline" : "Not Now"}
          </Button>
          {!noting && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setNoting(true)}>
              {calm ? "Add a Note" : "Add a note"}
            </Button>
          )}
        </div>
      )}
    </CardShell>
  );
}

const WALL_TEXT: Readonly<Record<SignInApproval["wall"], string>> = {
  login: "It reached a sign-in page.",
  two_factor: "It needs a 2FA code.",
  captcha: "It needs you to solve a CAPTCHA.",
  other: "It needs you in its browser tab.",
};

const COMPUTER_WALL_TEXT: Readonly<Record<SignInApproval["wall"], string>> = {
  ...WALL_TEXT,
  other: "It needs you on its computer.",
};

function SignInCard({
  environmentId,
  approval,
  result,
  busy,
  onAnswer,
  calm,
  openThread,
}: {
  environmentId: EnvironmentId;
  approval: SignInApproval;
  result: string | null;
  busy: boolean;
  onAnswer: Answer;
  calm: boolean;
  openThread: React.ReactNode;
}) {
  const openView = useOpenAgentView();
  const refreshTab = useAtomCommand(previewEnvironment.refresh, { reportFailure: false });
  const open = () => {
    // A fresh load drops anything a script put on the page before the owner types.
    if (approval.tabId)
      void refreshTab({
        environmentId,
        input: {
          threadId: ThreadId.make(approval.threadId),
          tabId: PreviewTabId.make(approval.tabId),
        },
      });
    openView(environmentId, approval.threadId, { kind: "preview", tabId: approval.tabId });
  };
  const openComputer = () => {
    useThreadPanelSurfaceStore
      .getState()
      .choose(scopeThreadRef(environmentId, ThreadId.make(approval.threadId)), "computer");
    openView(environmentId, approval.threadId, { kind: "preview", tabId: null });
  };
  return (
    <CardShell
      label={`${approval.agentLabel} needs you to sign in at ${approval.host}`}
      icon={<LogIn size={16} aria-hidden />}
      title={`${approval.agentLabel} needs you to sign in at ${approval.host}`}
      meta="Sign in"
      result={result}
      calm={calm}
    >
      <p data-wb-task-detail="">
        {approval.computerAgentId === SHARED_BROWSER_AGENT_ID
          ? `${WALL_TEXT[approval.wall]} Open live view shows the shared browser in the side panel. Press Take Control there and sign in yourself. The sign-in stays saved in the shared browser, for every thread. The agent waits until you press Done, so it never sees what you type.`
          : approval.computerAgentId
            ? `${COMPUTER_WALL_TEXT[approval.wall]} Open live view shows its computer in the side panel. Press Take Control there and sign in yourself. The sign-in stays saved on its computer. The agent waits until you press Done, so it never sees what you type.`
            : `${WALL_TEXT[approval.wall]} Sign in yourself in its browser tab. The tab reloads when you open it, and the agent's browser tools stay paused until you press Done, so CodeWrench never hands it what you type.`}
      </p>
      <ThreadContextSnippet
        threadTitle={approval.threadTitle}
        latestAssistantPreview={approval.latestAssistantPreview}
        calm={calm}
      />
      {openThread}
      {!result && (
        <div data-wb-task-actions="">
          {approval.computerAgentId ? (
            <Button size="sm" onClick={openComputer}>
              <Monitor size={14} aria-hidden />
              {calm ? "Open Live View" : "Open live view"}
            </Button>
          ) : (
            <Button size="sm" onClick={open}>
              <ExternalLink size={14} aria-hidden />
              {calm ? "Open Browser Tab" : "Open browser tab"}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void onAnswer({ _tag: "sign_in", id: approval.id, decision: "done" }, "Done")
            }
          >
            Done
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void onAnswer({ _tag: "sign_in", id: approval.id, decision: "dismiss" }, "Closed")
            }
          >
            Close
          </Button>
        </div>
      )}
    </CardShell>
  );
}

/**
 * The cards an agent raised for the owner: a key it wants to use, money it wants to spend, a
 * sign-in it cannot do itself. Shown in Tasks > Needs you and in Main, and a thread's sign-in cards
 * above its composer. Every answer goes to the server, which is where it is enforced; a card
 * answered here stays with its result until the view closes, unless `keepAnswered` is false.
 */
export function AgentApprovalCards({
  environmentId,
  approvals,
  agentId = null,
  keepAnswered = true,
  calm = false,
}: {
  environmentId: EnvironmentId;
  approvals: ReadonlyArray<AgentApproval>;
  /** Only this agent's cards; null for every agent's. */
  agentId?: string | null;
  keepAnswered?: boolean;
  /** Keep Today's context free of tool output; raw details live in its disclosure. */
  calm?: boolean;
}) {
  const minute = useNowMinute();
  const nowMs = Date.parse(`${minute}:00Z`);
  const answerCommand = useAtomCommand(serverEnvironment.agentApprovalsAnswer, {
    reportFailure: false,
  });
  const [handled, setHandled] = useState<
    ReadonlyArray<{ approval: AgentApproval; result: string }>
  >([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const shown = useMemo(() => {
    const live = approvals.filter(
      (approval) => !handled.some((entry) => entry.approval.id === approval.id),
    );
    return [
      ...live.map((approval) => ({ approval, result: null as string | null })),
      ...(keepAnswered ? handled : []),
    ].filter(({ approval }) => agentId === null || approval.agentId === agentId);
  }, [approvals, handled, agentId, keepAnswered]);

  const answerFor =
    (approval: AgentApproval): Answer =>
    async (input, result) => {
      setBusy(approval.id);
      setErrors(({ [approval.id]: _dropped, ...rest }) => rest);
      const outcome = await answerCommand({ environmentId, input });
      setBusy(null);
      if (outcome._tag === "Failure") {
        if (isAtomCommandInterrupted(outcome)) return;
        setErrors((current) => ({
          ...current,
          [approval.id]: answerError(squashAtomCommandFailure(outcome)),
        }));
        return;
      }
      setHandled((current) => [...current, { approval, result }]);
    };

  if (shown.length === 0) return null;
  return (
    <ul data-wb-task-list="" data-wb-approval-list="" aria-label="Waiting for your OK">
      {shown.map(({ approval, result }) => {
        const display = calm ? approvalDisplay(approval) : approval;
        const common = {
          result,
          calm,
          busy: busy === approval.id,
          onAnswer: answerFor(approval),
        };
        // The Today detail sheet provides its own navigation next to the card.
        const openThread =
          !calm && display.threadId ? (
            <OpenThreadButton environmentId={environmentId} threadId={display.threadId} />
          ) : null;
        return (
          <li key={approval.id}>
            {display._tag === "secret_use" ? (
              <SecretUseCard openThread={openThread} approval={display} nowMs={nowMs} {...common} />
            ) : display._tag === "spend" ? (
              <SpendCard
                openThread={openThread}
                approval={display}
                nowMs={nowMs}
                {...common}
                onError={(message) =>
                  setErrors((current) => ({ ...current, [approval.id]: message }))
                }
              />
            ) : (
              <SignInCard
                environmentId={environmentId}
                openThread={openThread}
                approval={display}
                {...common}
              />
            )}
            {errors[approval.id] && (
              <p role="alert" data-wb-task-error="">
                {errors[approval.id]}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function approvalDisplay(approval: AgentApproval): AgentApproval {
  const agentLabel = calmText(approval.agentLabel, "The agent");
  switch (approval._tag) {
    case "secret_use":
      return {
        ...approval,
        agentLabel,
        secretName: calmText(approval.secretName, "this key"),
        purpose: calmText(approval.purpose, "continue this task"),
      };
    case "spend":
      return {
        ...approval,
        agentLabel,
        payee: calmText(approval.payee, "The requested payee"),
        purpose: calmText(approval.purpose, "The agent needs your spending approval."),
        link: approval.link && calmText(linkHost(approval.link), "") ? approval.link : null,
      };
    case "sign_in":
      return { ...approval, agentLabel, host: calmText(approval.host, "the requested site") };
  }
}
