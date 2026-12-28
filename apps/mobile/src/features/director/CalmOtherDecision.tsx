import { CLOSED_BY_OWNER, closeTarget } from "@t3tools/client-runtime/operations/agent-tasks";
import {
  containsCardNumber,
  paymentDataMessage,
  PreviewTabId,
  SPEND_NOTE_MAX,
  ThreadId,
  type AgentApprovalAnswerInput,
  type AgentTaskItem,
  type EnvironmentId,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import {
  calmText,
  titleCaseLabel,
  type DecisionUrgencyReason,
  type OtherDecisionSource,
} from "@t3tools/shared/calmInbox";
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
import { useNavigation } from "@react-navigation/native";
import { useMemo, useRef, useState } from "react";
import { Alert, Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { tryOpenExternalUrl, type ExternalUrlTarget } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { browserTabController } from "../browser/browserControllers";
import { browserStore, browserTabKey } from "../browser/browserStore";
import { TaskCard } from "../tasks/TaskCard";
import { accessAmount } from "../tasks/tasks.logic";
import type { DecisionSession } from "./CalmBoardRow";
import { CalmButton, CalmRow } from "./CalmRow";
import { ageWords } from "./director.logic";
import { useDirectorCommand, type useDirectorDeviceState } from "./useDirector";
import { otherDecisionKey } from "./otherDecision.logic";

export type { OtherDecisionSource } from "@t3tools/shared/calmInbox";

interface Props {
  source: OtherDecisionSource;
  environmentId: EnvironmentId;
  session?: DecisionSession | undefined;
  agents: ReadonlyMap<string, WorkspaceAgent>;
  nowMs: number;
  device: ReturnType<typeof useDirectorDeviceState>;
  onOpen: (threadId: string) => void;
  focusNonce?: number | undefined;
  onFocusConsumed?: (() => void) | undefined;
  urgencyLabel?: string | null | undefined;
  urgencyReason?: DecisionUrgencyReason | null | undefined;
}

type Access =
  | { kind: "secret_use"; id: string; name: string; purpose: string | null }
  | {
      kind: "spend";
      id: string;
      amount: string;
      payee: string;
      purpose: string | null;
      link: string | null;
    }
  | {
      kind: "sign_in";
      id: string;
      host: string;
      reason: string | null;
      url: string | null;
      tabId: string | null;
      computer: boolean;
    };

interface ExternalDraft {
  readonly answer: string;
  readonly thisClientOnly: boolean;
}

function spendDraftKey(environmentId: EnvironmentId, accessId: string): string {
  return JSON.stringify([environmentId, "spend", accessId]);
}

function externalDraftKey(environmentId: EnvironmentId, questionId: string): string {
  return JSON.stringify([environmentId, "externalInbox", questionId]);
}

function readExternalDraft(raw: string | undefined): ExternalDraft {
  if (!raw) return { answer: "", thisClientOnly: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      const record = parsed as { answer?: unknown; thisClientOnly?: unknown };
      return {
        answer: typeof record.answer === "string" ? record.answer : "",
        thisClientOnly: record.thisClientOnly === true,
      };
    }
  } catch {
    return { answer: raw, thisClientOnly: false };
  }
  return { answer: "", thisClientOnly: false };
}

function writeExternalDraft(
  session: DecisionSession | undefined,
  key: string,
  draft: ExternalDraft,
) {
  if (!session) return;
  if (draft.answer || draft.thisClientOnly) {
    session.drafts.set(key, JSON.stringify(draft));
  } else {
    session.drafts.delete(key);
  }
}

function spendAmount(amount: string, currency: string) {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(Number(amount));
  } catch {
    return calmText(`${amount} ${currency}`, "the requested amount");
  }
}

function accessOf(source: OtherDecisionSource): Access | null {
  if (source.kind === "approval") {
    const approval = source.approval;
    switch (approval._tag) {
      case "secret_use":
        return {
          kind: approval._tag,
          id: approval.id,
          name: approval.secretName,
          purpose: approval.purpose,
        };
      case "spend":
        return {
          kind: approval._tag,
          id: approval.id,
          amount: spendAmount(approval.amount, approval.currency),
          payee: approval.payee,
          purpose: approval.purpose,
          link: approval.link,
        };
      case "sign_in":
        return {
          kind: approval._tag,
          id: approval.id,
          host: approval.host,
          url: approval.url,
          tabId: approval.tabId,
          computer: !!approval.computerAgentId,
          reason: {
            login: "The agent reached a sign-in page.",
            two_factor: "The agent needs a two-factor code.",
            captcha: "The agent needs you to solve a CAPTCHA.",
            other: "The agent needs help signing in.",
          }[approval.wall],
        };
    }
  }
  if (source.kind !== "task" || !source.task.access) return null;
  const access = source.task.access;
  // Older task projections can still be answered while the richer approval stream is unavailable.
  switch (access.kind) {
    case "secret":
      return {
        kind: "secret_use",
        id: access.requestId,
        name: access.service ?? "Saved key",
        purpose: access.reason,
      };
    case "spend":
      return {
        kind: "spend",
        id: access.requestId,
        amount: accessAmount(access) ?? "",
        payee: access.service ?? "Requested payee",
        purpose: access.reason,
        link: access.url,
      };
    case "sign-in":
      return {
        kind: "sign_in",
        id: access.requestId,
        host: access.service ?? "the requested site",
        reason: access.reason,
        url: access.url,
        tabId: null,
        computer: false,
      };
  }
}

function summary(source: OtherDecisionSource, access: Access | null) {
  if (access?.kind === "sign_in")
    return {
      title: `Sign in at ${calmText(access.host, "the requested site")}`,
      ask: "Sign in yourself, then tell the agent when you are done.",
      action: "Sign In",
    };
  if (access?.kind === "secret_use")
    return {
      title: "Permission to Use a Key",
      ask: calmText(access.purpose, "The agent needs permission to use a saved key."),
      action: "Review",
    };
  if (access?.kind === "spend")
    return {
      title: access.amount
        ? `Approve ${access.amount}`
        : source.kind === "task"
          ? calmText(source.task.title, "Spending Request")
          : "Spending Request",
      ask: calmText(access.purpose, "The agent is waiting for your spending approval."),
      action: "Review",
    };
  if (source.kind === "pr")
    return {
      title: calmText(source.pr.title, `Pull Request #${source.pr.number}`),
      ask: `Review pull request #${source.pr.number} in ${calmText(source.pr.repo, "the repository")}.`,
      action: "Review PR",
    };
  if (source.kind === "externalInbox")
    return {
      title: source.question.clientName
        ? `Team Inbox Asks About ${calmText(source.question.clientName, "a Client")}`
        : "Team Inbox Has a Question",
      ask: calmText(
        formatExternalQuestionPrompt(source.question.question, source.question.clientName),
        "Team Inbox is waiting for your guidance.",
      ),
      action: "Answer",
    };
  if (source.kind === "voice")
    return {
      title: "Finish This on Screen",
      ask: calmText(source.ask.text, "A request made by voice needs your attention."),
      action: "Done",
    };
  const task = source.kind === "task" ? source.task : null;
  return {
    title: calmText(task?.title, "Agent Request"),
    ask: calmText(
      task?.request?.questions?.[0]?.question ?? task?.detail,
      "The agent is waiting for your decision.",
    ),
    action: task?.need === "input" ? "Answer" : "Review",
  };
}

/** Keep every provider id and answer value when formatting its controls for Today. */
function displayTask(task: AgentTaskItem): AgentTaskItem {
  const request = task.request;
  return {
    ...task,
    title: titleCaseLabel(calmText(task.title, "Agent Request")),
    detail: calmText(task.detail, "") || null,
    ownerLabel: calmText(task.ownerLabel, "") || null,
    ...(task.pullRequest && {
      pullRequest: {
        ...task.pullRequest,
        title: titleCaseLabel(calmText(task.pullRequest.title, "Pull Request")),
      },
    }),
    ...(request && {
      request: {
        ...request,
        appName: calmText(request.appName, ""),
        detail: calmText(request.detail, "See Technical Details for the original request."),
        files: [],
        moreFiles: 0,
        options: request.options?.map((option) => ({
          ...option,
          label: titleCaseLabel(
            calmText(
              option.label,
              {
                accept: "Approve",
                decline: "Deny",
                cancel: "Cancel",
                acceptForSession: "Approve for This Session",
                acceptAlways: "Always Approve",
              }[option.decision],
            ),
          ),
        })),
        questions: request.questions?.map((question) => ({
          ...question,
          header: titleCaseLabel(calmText(question.header, "Question")),
          question: calmText(question.question, "What should the agent do?"),
          options: question.options.map((option, index) => ({
            value: option.value ?? option.label,
            label: titleCaseLabel(calmText(option.label, `Option ${index + 1}`)),
            description: calmText(option.description, ""),
          })),
        })),
      },
    }),
  };
}

function dateLine(label: string, at: string | null | undefined, nowMs: number) {
  const age = at && ageWords(at, nowMs);
  return age ? [`${label} · ${age}`] : [];
}

async function openLink(url: string, target: ExternalUrlTarget) {
  if (!/^https?:\/\//i.test(url) || !(await tryOpenExternalUrl(url, target)))
    Alert.alert("Could not open the link.");
}

export function CalmOtherDecision(props: Props) {
  return (
    <Decision
      key={JSON.stringify([props.environmentId, props.source.kind, otherDecisionKey(props.source)])}
      {...props}
    />
  );
}

function Decision({
  source,
  environmentId,
  session,
  agents,
  device,
  nowMs,
  onOpen,
  focusNonce,
  onFocusConsumed,
  urgencyLabel,
  urgencyReason,
}: Props) {
  const access = accessOf(source);
  const copy = summary(source, access);
  const title = titleCaseLabel(copy.title);
  const key = otherDecisionKey(source);
  const task = source.kind === "task" ? source.task : null;
  const approval = source.kind === "approval" ? source.approval : null;
  const agent = agents.get(approval?.agentId ?? task?.agentId ?? "");
  const threadId = approval?.threadId ?? task?.threadId;
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const answer = useAtomCommand(serverEnvironment.agentApprovalsAnswer, { reportFailure: false });
  const cancelApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const dismissInput = useAtomCommand(threadEnvironment.dismissUserInput, { reportFailure: false });
  const externalCommand = useDirectorCommand(environmentId);
  const run = async (
    send: () => Promise<{ _tag: string }>,
    label: string,
    onSuccess?: () => void,
  ) => {
    if (sending.current || result) return;
    sending.current = true;
    setBusy(true);
    try {
      if ((await send())._tag === "Success") {
        onSuccess?.();
        setResult(label);
      } else
        Alert.alert(
          "Could not save your answer.",
          "The request may have been answered on another device.",
        );
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const sendAnswer = (input: AgentApprovalAnswerInput, label: string) =>
    run(
      () => answer({ environmentId, input }),
      label,
      () => {
        if (input._tag === "spend") {
          session?.drafts.delete(spendDraftKey(environmentId, input.id));
        }
      },
    );
  function close() {
    if (access) {
      if (access.kind === "sign_in")
        void sendAnswer({ _tag: access.kind, id: access.id, decision: "dismiss" }, "Dismissed");
      else void sendAnswer({ _tag: access.kind, id: access.id, decision: "deny" }, "Denied");
      return;
    }
    const target = task && closeTarget(task);
    if (target?.kind === "request") {
      const input = {
        threadId: ThreadId.make(target.threadId),
        requestId: target.requestId,
        reason: CLOSED_BY_OWNER,
      };
      void run(
        () =>
          task?.request?.kind === "user_input"
            ? dismissInput({ environmentId, input })
            : cancelApproval({ environmentId, input: { ...input, decision: "cancel" } }),
        "Closed",
      );
      return;
    }
    device.setNotNow(`closed:${key}`);
  }
  const done =
    source.kind === "voice" ? () => device.markVoiceAskDone(source.ask.sequence) : undefined;
  const history =
    source.kind === "voice"
      ? dateLine("Asked by Voice", source.ask.at, nowMs)
      : approval
        ? dateLine("Requested", approval.createdAt, nowMs)
        : task
          ? [
              ...dateLine("Started", task.startedAt, nowMs),
              ...dateLine("Requested", task.request?.createdAt, nowMs),
              ...dateLine("Updated", task.updatedAt, nowMs),
            ]
          : [];
  const evidence = [
    ...(source.kind === "voice" && source.ask.why
      ? [calmText(source.ask.why, "See Technical Details for the original explanation.")]
      : []),
    ...(task?.pullRequest
      ? [
          `PR #${task.pullRequest.number} · ${calmText(task.pullRequest.title, "Linked pull request")}`,
        ]
      : []),
    ...(task?.request?.files?.length
      ? [
          `${task.request.files.length + (task.request.moreFiles ?? 0)} files in this request. See Technical Details for their names.`,
        ]
      : []),
    ...(source.kind === "pr"
      ? [`${calmText(source.pr.repo, "Repository")} #${source.pr.number}`]
      : []),
    ...(source.kind === "externalInbox"
      ? [
          [
            formatExternalChannel(source.question.channel),
            source.question.clientName,
            source.question.urgent ? "Urgent" : null,
            externalRepliedSinceAsked(source.question) ? "Already Replied" : null,
            formatExternalWaitAge(source.question.ageMinutes)
              ? `Waiting ${formatExternalWaitAge(source.question.ageMinutes)}`
              : null,
          ]
            .filter(Boolean)
            .join(" · "),
        ]
      : []),
  ];
  const record =
    task ??
    approval ??
    (source.kind === "voice"
      ? source.ask
      : source.kind === "pr"
        ? source.pr
        : source.kind === "externalInbox"
          ? source.question
          : null);
  const technical = useMemo(() => JSON.stringify(record, null, 2), [record]);
  return (
    <View>
      <CalmRow
        focusNonce={focusNonce}
        onFocusConsumed={onFocusConsumed}
        title={title}
        ask={result ?? copy.ask}
        threadTitle={approval?.threadTitle}
        latestAssistantPreview={approval?.latestAssistantPreview}
        agent={agent}
        needsYou={!result}
        primaryLabel={result ?? copy.action}
        onPrimary={done}
        secondaryAction={
          !result && threadId
            ? {
                label: "Open Thread",
                accessibilityLabel: "Open Thread, " + title,
                onPress: () => onOpen(threadId),
              }
            : undefined
        }
        urgencyLabel={urgencyLabel}
        urgencyReason={urgencyReason}
        disabled={busy || !!result}
        onNotNow={() => device.setNotNow(key)}
        onCloseItem={source.kind === "externalInbox" ? undefined : close}
        technical={technical}
        {...(history.length ? { history } : {})}
        {...(evidence.length ? { evidence } : {})}
      >
        {(dismiss) => (
          <View className="gap-2">
            {access && !result ? (
              <AccessControls
                key={`${environmentId}:${access.kind}:${access.id}`}
                access={access}
                title={copy.title}
                environmentId={environmentId}
                session={session}
                threadId={threadId ?? null}
                busy={busy}
                send={sendAnswer}
                dismiss={dismiss}
                expiresAt={approval && approval._tag !== "sign_in" ? approval.expiresAt : null}
                nowMs={nowMs}
                otherThreads={
                  approval?._tag === "sign_in" ? (approval.alsoThreadIds?.length ?? 0) : 0
                }
              />
            ) : null}
            {task && !access ? (
              <TaskCard
                first
                row={{ environmentId, environmentLabel: null, item: displayTask(task) }}
                agentName={calmText(agent?.profile.name, "") || null}
                now={nowMs}
                result={result}
                onHandled={setResult}
                onOpen={(_env, id) => {
                  dismiss();
                  onOpen(id);
                }}
              />
            ) : null}
            {source.kind === "pr" && (
              <CalmButton
                label="Open Pull Request"
                primary
                onPress={() => void openLink(source.pr.url, "pull-request")}
              />
            )}
            {source.kind === "externalInbox" && !result && (
              <MobileExternalAnswerControls
                key={`${environmentId}:${source.question.id}`}
                environmentId={environmentId}
                command={externalCommand}
                session={session}
                question={source.question}
                onAnswered={(thisClientOnly, sharedAnswerSaved) => {
                  session?.drafts.delete(externalDraftKey(environmentId, source.question.id));
                  setResult(
                    thisClientOnly
                      ? "Answered for This Client"
                      : sharedAnswerSaved === true
                        ? "Answered for Future Clients"
                        : "Answered",
                  );
                  dismiss();
                }}
                onDismissed={() => {
                  session?.drafts.delete(externalDraftKey(environmentId, source.question.id));
                  setResult("No Reply Needed");
                  dismiss();
                }}
                onOpenPortal={() =>
                  source.question.portalUrl
                    ? void openLink(source.question.portalUrl, "markdown-link")
                    : undefined
                }
              />
            )}
            {done && (
              <CalmButton
                label="Mark Done"
                primary
                onPress={() => {
                  done();
                  dismiss();
                }}
              />
            )}
            {threadId && (
              <CalmButton
                label="Open Thread"
                onPress={() => {
                  dismiss();
                  onOpen(threadId);
                }}
              />
            )}
          </View>
        )}
      </CalmRow>
    </View>
  );
}

function AccessControls({
  access,
  title,
  environmentId,
  session,
  threadId,
  busy,
  send,
  dismiss,
  expiresAt,
  nowMs,
  otherThreads,
}: {
  access: Access;
  title: string;
  environmentId: EnvironmentId;
  session?: DecisionSession | undefined;
  threadId: string | null;
  busy: boolean;
  send: (input: AgentApprovalAnswerInput, label: string) => Promise<void>;
  dismiss: () => void;
  expiresAt: string | null;
  nowMs: number;
  otherThreads: number;
}) {
  const draftKey = access.kind === "spend" ? spendDraftKey(environmentId, access.id) : null;
  const [note, setNote] = useState(() => (draftKey ? (session?.drafts.get(draftKey) ?? "") : ""));
  const [noting, setNoting] = useState(() => Boolean(draftKey && session?.drafts.get(draftKey)));
  const navigation = useNavigation();
  const expired = expiresAt !== null && Date.parse(expiresAt) <= nowMs;
  const disabled = busy || expired;
  if (access.kind === "sign_in") {
    const tabKey =
      threadId &&
      access.tabId &&
      browserTabKey(environmentId, ThreadId.make(threadId), PreviewTabId.make(access.tabId));
    const localTab = tabKey && !access.computer ? browserStore.getState().tabs[tabKey] : null;
    return (
      <>
        <Text className="text-base text-foreground">
          {calmText(access.reason, "The agent needs you to sign in.")}
          {access.computer || (tabKey && !localTab)
            ? " Finish signing in on the computer where the agent is working."
            : ""}
        </Text>
        {otherThreads > 0 && (
          <Text className="text-sm text-foreground-muted">
            Your answer applies to {otherThreads + 1} waiting threads.
          </Text>
        )}
        {localTab ? (
          <CalmButton
            label="Open Browser Tab"
            onPress={async () => {
              try {
                (await browserTabController(localTab.key, 2000)).reload();
                browserStore.setCurrent(localTab.key);
                dismiss();
                navigation.navigate("ThreadBrowser", {
                  environmentId,
                  threadId: localTab.threadId,
                });
              } catch {
                Alert.alert("Could not open the browser tab.");
              }
            }}
          />
        ) : !access.computer && !tabKey && access.url ? (
          <CalmButton
            label="Open Page"
            onPress={() => void openLink(access.url!, "provider-auth")}
          />
        ) : null}
        <CalmButton
          label="Finished Signing In"
          primary
          disabled={busy}
          onPress={() => void send({ _tag: "sign_in", id: access.id, decision: "done" }, "Done")}
        />
        <CalmButton
          label="Dismiss"
          disabled={busy}
          onPress={() =>
            void send({ _tag: "sign_in", id: access.id, decision: "dismiss" }, "Dismissed")
          }
        />
      </>
    );
  }
  const expiry = expiresAt && (
    <Text className="text-sm text-foreground-muted">
      {expired ? "This request has expired." : `Expires ${new Date(expiresAt).toLocaleString()}`}
    </Text>
  );
  if (access.kind === "secret_use") {
    return (
      <>
        <Text className="text-base text-foreground">
          Key · {calmText(access.name, "See Technical Details for the requested key.")}
        </Text>
        {expiry}
        <CalmButton
          primary
          label="Allow Once"
          disabled={disabled}
          onPress={() =>
            void send({ _tag: "secret_use", id: access.id, decision: "allow_once" }, "Allowed Once")
          }
        />
        <CalmButton
          label="Allow for This Task"
          disabled={disabled}
          onPress={() =>
            void send(
              { _tag: "secret_use", id: access.id, decision: "allow_task" },
              "Allowed for This Task",
            )
          }
        />
        <CalmButton
          label="Deny"
          disabled={disabled}
          onPress={() =>
            void send({ _tag: "secret_use", id: access.id, decision: "deny" }, "Denied")
          }
        />
      </>
    );
  }
  const payee = calmText(access.payee, "See Technical Details for the requested payee.");
  function spend(decision: "approve" | "deny") {
    const trimmed = note.trim();
    if (containsCardNumber(trimmed)) return Alert.alert(paymentDataMessage("card_number"));
    const submit = () =>
      void send(
        { _tag: "spend", id: access.id, decision, ...(trimmed ? { note: trimmed } : {}) },
        decision === "approve" ? "Approved" : "Denied",
      );
    if (decision === "approve")
      Alert.alert(title, payee, [
        { text: "Cancel", style: "cancel" },
        { text: "Approve", onPress: submit },
      ]);
    else submit();
  }
  return (
    <>
      <Text className="text-base text-foreground">Payee · {payee}</Text>
      {expiry}
      {access.link && (
        <CalmButton
          label="Open Payment Link"
          onPress={() => void openLink(access.link!, "markdown-link")}
        />
      )}
      {noting ? (
        <TextInput
          accessibilityLabel="Note for the Agent"
          placeholder="Optional note"
          placeholderTextColorClassName="accent-placeholder"
          value={note}
          onChangeText={(next) => {
            setNote(next);
            if (!draftKey) return;
            if (next) session?.drafts.set(draftKey, next);
            else session?.drafts.delete(draftKey);
          }}
          maxLength={SPEND_NOTE_MAX}
          editable={!busy}
          multiline
          className="min-h-11 rounded-xl bg-subtle px-3 py-2 text-base text-foreground"
        />
      ) : (
        <CalmButton label="Add a Note" disabled={disabled} onPress={() => setNoting(true)} />
      )}
      <CalmButton label="Approve" primary disabled={disabled} onPress={() => spend("approve")} />
      <CalmButton label="Deny" disabled={disabled} onPress={() => spend("deny")} />
    </>
  );
}

function MobileExternalAnswerControls(props: {
  environmentId: EnvironmentId;
  command: ReturnType<typeof useDirectorCommand>;
  session?: DecisionSession | undefined;
  question: Extract<OtherDecisionSource, { kind: "externalInbox" }>["question"];
  onAnswered: (thisClientOnly: boolean, sharedAnswerSaved: boolean | null) => void;
  onDismissed: () => void;
  onOpenPortal: () => void;
}) {
  const { command, question } = props;
  const draftKey = externalDraftKey(props.environmentId, question.id);
  const initialDraft = readExternalDraft(props.session?.drafts.get(draftKey));
  const draftRef = useRef<ExternalDraft>(initialDraft);
  const [answer, setAnswer] = useState(initialDraft.answer);
  // Answers teach Team Inbox for future clients unless Owner keeps one to this client, as in the portal.
  const [thisClientOnly, setThisClientOnly] = useState(initialDraft.thisClientOnly);
  const [confirmingDismiss, setConfirmingDismiss] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Read once: the label says when the reply went out, not a clock that keeps ticking.
  const [renderedAtMs] = useState(() => Date.now());
  // Only a reply after the shown question counts; an older one does not answer it.
  const repliedLabel = formatExternalRepliedSince(
    externalRepliedSinceAsked(question),
    renderedAtMs,
  );
  const earlierCount = question.collapsedQuestionIds?.length ?? 0;

  const updateDraft = (patch: Partial<ExternalDraft>) => {
    const next: ExternalDraft = {
      answer: patch.answer ?? draftRef.current.answer,
      thisClientOnly: patch.thisClientOnly ?? draftRef.current.thisClientOnly,
    };
    draftRef.current = next;
    if (patch.answer !== undefined) setAnswer(next.answer);
    if (patch.thisClientOnly !== undefined) setThisClientOnly(next.thisClientOnly);
    writeExternalDraft(props.session, draftKey, next);
  };

  const answerKey = `externalInbox:${question.id}`;
  const dismissKey = `externalInbox:dismiss:${question.id}`;
  const pendingAnswer = command.pending === answerKey;
  const pendingDismiss = command.pending === dismissKey;
  const pending = pendingAnswer || pendingDismiss;
  const trimmed = answer.trim();
  const error =
    command.notice?.tone === "error" &&
    (command.notice.key === answerKey || command.notice.key === dismissKey)
      ? command.notice.text
      : null;

  const channelLabel = formatExternalChannel(question.channel) ?? "Team Inbox";
  const waitAge = formatExternalWaitAge(question.ageMinutes);
  const reasonBadges = useMemo(() => formatExternalReasons(question.reasons), [question.reasons]);
  const proposedIsHoldingReply = (question.reasons ?? []).some((reason) =>
    reason.trim().toLowerCase().startsWith("holding_reply"),
  );
  const recentMessages = question.recentMessages ?? [];
  const showThreadHistory = recentMessages.length > 0;

  const submit = async () => {
    if (!trimmed || pending) return;
    setConfirmingDismiss(false);
    const res = await command.run(
      {
        _tag: "external_inbox.answer",
        questionId: question.id,
        answer: trimmed,
        ...(thisClientOnly ? { thisClientOnly: true } : {}),
      },
      {
        key: answerKey,
        success: (sent) =>
          externalAnswerConfirmation(thisClientOnly, sent.externalSharedAnswerSaved),
        failure: "Could not send answer to Team Inbox",
      },
    );
    if (res !== null) props.onAnswered(thisClientOnly, res.externalSharedAnswerSaved ?? null);
  };

  const dismissNoReply = async () => {
    if (pending) return;
    if (!confirmingDismiss) {
      setConfirmingDismiss(true);
      return;
    }
    const res = await command.run(
      {
        _tag: "external_inbox.answer",
        questionId: question.id,
        answer: trimmed,
        ...(thisClientOnly ? { thisClientOnly: true } : {}),
        noReplyNeeded: true,
      },
      {
        key: dismissKey,
        success: "Marked Team Inbox's question as no reply needed.",
        failure: "Could not mark question as no reply needed",
      },
    );
    if (res !== null) {
      setConfirmingDismiss(false);
      props.onDismissed();
    }
  };

  const sendButton = (
    <CalmButton
      label={pendingAnswer ? "Sending…" : "Send Answer"}
      primary={!repliedLabel}
      disabled={!trimmed || pending}
      onPress={() => void submit()}
    />
  );
  // With a reply already sent, closing the question is the likely choice, so it leads.
  const dismissButton = (
    <CalmButton
      label={
        pendingDismiss
          ? "Dismissing…"
          : confirmingDismiss
            ? "Tap Again to Confirm No Reply Needed"
            : "No Reply Needed"
      }
      primary={Boolean(repliedLabel)}
      disabled={pending}
      onPress={() => void dismissNoReply()}
    />
  );

  return (
    <View className="gap-2.5">
      <View className="flex-row flex-wrap items-center gap-1.5">
        <View className="rounded-full border border-border bg-subtle px-2.5 py-0.5">
          <Text className="text-xs font-medium text-foreground-muted">{channelLabel}</Text>
        </View>
        {waitAge ? (
          <View className="rounded-full border border-border bg-subtle px-2.5 py-0.5">
            <Text className="text-xs font-medium text-foreground-muted">Waiting {waitAge}</Text>
          </View>
        ) : null}
        {repliedLabel ? (
          <View className="rounded-full border border-border bg-subtle px-2.5 py-0.5">
            <Text className="text-xs font-semibold text-foreground">✓ {repliedLabel}</Text>
          </View>
        ) : null}
        {earlierCount > 0 ? (
          <View className="rounded-full border border-border bg-subtle px-2.5 py-0.5">
            <Text className="text-xs text-foreground-muted">
              {earlierCount === 1 ? "1 Earlier Question" : `${earlierCount} Earlier Questions`}
            </Text>
          </View>
        ) : null}
        {question.urgent ? (
          <View className="rounded-full border border-danger-border bg-danger-subtle px-2.5 py-0.5">
            <Text className="text-xs font-semibold text-danger-foreground">Urgent</Text>
          </View>
        ) : null}
        {reasonBadges.map((badge) => (
          <View key={badge} className="rounded-full border border-border bg-subtle px-2.5 py-0.5">
            <Text className="text-xs text-foreground-muted">{badge}</Text>
          </View>
        ))}
      </View>

      {question.clientMessage ? (
        <View className="gap-1 rounded-xl border border-border bg-subtle px-3 py-2">
          <Text className="text-xs font-semibold text-foreground-muted">
            {question.clientName ? `${question.clientName} said` : "Client message"}
          </Text>
          <Text className="text-sm text-foreground">{question.clientMessage}</Text>
        </View>
      ) : null}

      {showThreadHistory ? (
        <View className="rounded-xl border border-border bg-subtle px-3 py-2">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Recent conversation (${recentMessages.length})`}
            accessibilityState={{ expanded: historyOpen }}
            onPress={() => setHistoryOpen((prev) => !prev)}
            className="min-h-8 flex-row items-center justify-between"
          >
            <Text className="text-xs font-semibold text-foreground-muted">
              Recent conversation ({recentMessages.length}{" "}
              {recentMessages.length === 1 ? "message" : "messages"})
            </Text>
            <Text className="text-xs text-foreground-muted">{historyOpen ? "−" : "+"}</Text>
          </Pressable>
          {historyOpen ? (
            <View className="mt-2 gap-2 border-t border-border pt-2">
              {recentMessages.map((msg, index) => (
                <View
                  // oxlint-disable-next-line react/no-array-index-key -- Fixed ordered message history where two messages can share a timestamp.
                  key={`${index}-${msg.createdAt}-${msg.direction}`}
                  className={
                    msg.direction === "INBOUND"
                      ? "rounded-lg bg-grouped-card px-2.5 py-1.5"
                      : "rounded-lg border border-border bg-screen px-2.5 py-1.5"
                  }
                >
                  <Text className="mb-0.5 text-xs font-semibold text-foreground-muted">
                    {messageSpeakerLabel(msg.direction, msg.authorType, question.clientName)}
                  </Text>
                  <Text className="text-sm text-foreground">{msg.body}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {question.proposedReply ? (
        <View className="gap-1.5 rounded-xl border border-border bg-subtle px-3 py-2">
          <View className="flex-row flex-wrap items-center justify-between gap-2">
            <Text className="text-xs font-semibold text-foreground-muted">
              Team Inbox’s Holding / Drafted Reply
            </Text>
            {!proposedIsHoldingReply ? (
              <CalmButton
                label="Use Draft"
                disabled={pending || trimmed.length > 0}
                onPress={() => {
                  // Team Inbox's draft is written to this client, not a rule for future clients.
                  updateDraft({ answer: question.proposedReply ?? "", thisClientOnly: true });
                  setConfirmingDismiss(false);
                }}
              />
            ) : null}
          </View>
          <Text className="text-sm text-foreground">{question.proposedReply}</Text>
        </View>
      ) : null}

      {repliedLabel ? (
        <Text className="text-sm text-foreground-muted">
          The client already has a reply. Choose No Reply Needed unless Team Inbox still owes them
          an answer.
        </Text>
      ) : null}
      {earlierCount > 0 ? (
        <Text className="text-sm text-foreground-muted">
          This card stands for {earlierCount + 1} open questions on the same conversation.{" "}
          {repliedLabel
            ? "An answer or No Reply Needed closes all of them."
            : "An answer closes all of them; No Reply Needed closes the newest only."}
        </Text>
      ) : null}
      <TextInput
        accessibilityLabel="Answer for Team Inbox"
        value={answer}
        onChangeText={(next) => {
          updateDraft({ answer: next });
          setConfirmingDismiss(false);
        }}
        placeholder="Tell Team Inbox how to answer (or add an optional note before choosing No Reply Needed)…"
        placeholderTextColorClassName="accent-placeholder"
        multiline
        editable={!pending}
        className="min-h-20 rounded-xl border border-border bg-subtle px-3 py-2 text-sm text-foreground"
      />
      <View className="gap-1">
        <CalmButton
          label={thisClientOnly ? "This Client Only" : "Remember for Future Clients"}
          disabled={pending}
          onPress={() => updateDraft({ thisClientOnly: !draftRef.current.thisClientOnly })}
        />
        <Text className="text-xs text-foreground-muted">
          {externalAnswerScopeHint(thisClientOnly)} Tap to switch.
        </Text>
      </View>
      {repliedLabel ? (
        <>
          {dismissButton}
          {sendButton}
        </>
      ) : (
        <>
          {sendButton}
          {dismissButton}
        </>
      )}
      {question.portalUrl ? (
        <CalmButton label="Open in Portal" onPress={props.onOpenPortal} />
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
