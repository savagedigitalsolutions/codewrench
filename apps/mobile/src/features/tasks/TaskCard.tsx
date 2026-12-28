import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { checkRedirectNote } from "@t3tools/client-runtime/operations/agent-check-ins";
import { TASK_NEED_LABEL, stopTarget } from "@t3tools/client-runtime/operations/agent-tasks";
import {
  AGENT_CHECKIN_NOTE_MAX,
  ThreadId,
  type AgentApprovalAnswerInput,
  type AgentTaskItem,
  type EnvironmentId,
  type ProviderApprovalDecision,
} from "@t3tools/contracts";
import { useMemo, useState } from "react";
import { Alert, Linking, Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { ThreadContextSnippet } from "../../components/ThreadContextSnippet";
import { cn } from "../../lib/cn";
import {
  buildPendingUserInputAnswers,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../../lib/threadActivity";
import { useThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import {
  sendOrQueueThreadAction,
  THREAD_ACTION_QUEUED_NOTICE,
} from "../../state/thread-action-outbox";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ActionButton } from "../settings/components/ActionButton";
import { ClampedText } from "../settings/components/ClampedText";
import { FormField } from "../settings/components/ScheduleFields";
import {
  accessAmount,
  approvalChoices,
  approvalResult,
  approvalTone,
  mobileTaskActions,
  questionsOf,
  taskHint,
  taskWhen,
  type TaskRow,
} from "./tasks.logic";

interface CardContext {
  readonly environmentId: EnvironmentId;
  readonly item: AgentTaskItem;
  readonly busy: boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly onDone: (result: string) => void;
  readonly onError: (message: string) => void;
}

const failed = (result: { readonly _tag: string }) => result._tag === "Failure";

/**
 * One task: who it is for, what it is, and the buttons that answer it here. Every button goes
 * through the path the thread's own controls use: the approval and question responders, the
 * check-in review, and the thread interrupt.
 */
export function TaskCard(props: {
  readonly row: TaskRow;
  readonly first: boolean;
  readonly now: number;
  /** The agent's name, when the task works for one. */
  readonly agentName: string | null;
  /** Set once you acted: the card shows what happened instead of its buttons. */
  readonly result: string | null;
  readonly onHandled: (result: string) => void;
  readonly onOpen: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  readonly onNotNow?: (() => void) | undefined;
  readonly onBringBack?: (() => void) | undefined;
}) {
  const { item, environmentId } = props.row;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actions = props.result ? [] : mobileTaskActions(item);
  const showNotNow = !props.result && item.section === "needs-you" && Boolean(props.onNotNow);
  const showBringBack = !props.result && item.section === "needs-you" && Boolean(props.onBringBack);
  const context: CardContext = {
    environmentId,
    item,
    busy,
    setBusy,
    onDone: (text) => {
      setError(null);
      props.onHandled(text);
    },
    onError: setError,
  };
  const owner = props.agentName ?? item.ownerLabel ?? (item.agentId ? "Agent" : "Thread");
  const when = taskWhen(item, props.now);
  const subtitle = [owner, when, props.row.environmentLabel].filter(Boolean).join(" \u00b7 ");
  const hint = props.result ? null : taskHint(item);
  const threadId = item.threadId;
  const threadShell = useThreadShell(
    threadId ? scopeThreadRef(environmentId, ThreadId.make(threadId)) : null,
  );
  const contextThreadTitle = (() => {
    const candidate = threadShell?.title?.trim();
    if (!candidate) return null;
    return candidate.toLowerCase() === item.title.trim().toLowerCase() ? null : candidate;
  })();
  const latestAssistantPreview =
    threadShell?.source.latestVisibleMessage?.role === "assistant"
      ? threadShell.source.latestVisibleMessage.text
      : null;
  return (
    <View
      accessibilityLabel={`${item.title}${item.need ? `, ${TASK_NEED_LABEL[item.need]}` : ""}`}
      className={props.first ? "gap-3 p-4" : "gap-3 border-t border-border-subtle p-4"}
    >
      <View className="flex-row items-start gap-3">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-lg font-t3-medium text-foreground" numberOfLines={2}>
            {item.title}
          </Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={2}>
            {subtitle}
          </Text>
        </View>
        {props.result ? (
          <Text accessibilityRole="text" className="text-sm font-t3-medium text-primary-text">
            {props.result}
          </Text>
        ) : item.need ? (
          <Text className="text-sm font-t3-medium text-primary-text">
            {TASK_NEED_LABEL[item.need]}
          </Text>
        ) : null}
      </View>
      {item.detail ? <ClampedText text={item.detail} lines={4} /> : null}
      <ThreadContextSnippet
        threadTitle={contextThreadTitle}
        latestAssistantPreview={latestAssistantPreview}
        dedupeAgainst={item.detail}
      />
      {!props.result ? <RequestBody item={item} /> : null}
      {!props.result ? <AccessBody item={item} /> : null}
      {item.pullRequest ? (
        <Text className="text-sm text-foreground-muted">
          PR #{item.pullRequest.number} · {item.pullRequest.title}
        </Text>
      ) : null}
      {actions.includes("answer") ? <AnswerForm {...context} /> : null}
      {actions.includes("review-check-in") ? <CheckInActions {...context} /> : null}
      {actions.length > 0 || showNotNow || showBringBack ? (
        <View className="flex-row flex-wrap gap-2">
          {actions.includes("access") ? <AccessButtons {...context} /> : null}
          {actions.includes("approval") ? <ApprovalButtons {...context} /> : null}
          {actions.includes("stop") ? <StopButton {...context} /> : null}
          {actions.includes("mark-complete") ? (
            <CompletionButton {...context} action="complete" />
          ) : null}
          {actions.includes("reopen") ? <CompletionButton {...context} action="reopen" /> : null}
          {actions.includes("open") && threadId ? (
            <ActionButton
              label="Open"
              accessibilityLabel={`Open ${item.title}`}
              onPress={() => props.onOpen(environmentId, ThreadId.make(threadId))}
            />
          ) : null}
          {showNotNow && props.onNotNow ? (
            <ActionButton
              label="Not Now"
              accessibilityLabel={`Not now: ${item.title}`}
              disabled={busy}
              onPress={props.onNotNow}
            />
          ) : null}
          {showBringBack && props.onBringBack ? (
            <ActionButton
              label="Bring Back"
              accessibilityLabel={`Bring back: ${item.title}`}
              disabled={busy}
              onPress={props.onBringBack}
            />
          ) : null}
        </View>
      ) : null}
      {hint ? <Text className="text-sm text-foreground-muted">{hint}</Text> : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

/** The exact command, or the files a change touches, before you approve it. */
function RequestBody({ item }: { readonly item: AgentTaskItem }) {
  const request = item.request;
  if (!request || item.section !== "needs-you" || item.need !== "approval") return null;
  if (!request.respondable) return null;
  return (
    <View className="gap-1.5 rounded-2xl bg-subtle p-3">
      {request.appName ? (
        <Text className="text-sm text-foreground-muted">{request.appName} asks to:</Text>
      ) : null}
      {request.detail ? (
        <Text selectable className="font-mono text-sm text-foreground">
          {request.detail}
        </Text>
      ) : null}
      {request.files && request.files.length > 0 ? (
        <View accessibilityLabel="Files in this change" className="gap-0.5">
          {request.files.map((file) => (
            <Text key={file.name} className="font-mono text-sm text-foreground" numberOfLines={1}>
              {file.name}
              {file.additions !== undefined || file.deletions !== undefined
                ? `  +${file.additions ?? 0} \u2212${file.deletions ?? 0}`
                : ""}
            </Text>
          ))}
          {request.moreFiles ? (
            <Text className="text-sm text-foreground-muted">and {request.moreFiles} more</Text>
          ) : null}
        </View>
      ) : null}
      {!request.detail && !request.files?.length ? (
        <Text className="text-sm text-foreground-muted">
          The agent asks for {request.kind.replaceAll("-", " ")} permission.
        </Text>
      ) : null}
    </View>
  );
}

/** What a sign-in, spend or secret request is for: the service, the amount and the reason. */
function AccessBody({ item }: { readonly item: AgentTaskItem }) {
  const access = item.access;
  if (!access || item.section !== "needs-you") return null;
  const amount = accessAmount(access);
  const headline =
    access.kind === "sign-in"
      ? `Sign in${access.service ? ` to ${access.service}` : ""}`
      : access.kind === "spend"
        ? `Spend${amount ? ` ${amount}` : ""}${access.service ? ` on ${access.service}` : ""}`
        : `A secret${access.service ? ` for ${access.service}` : ""}`;
  return (
    <View className="gap-1 rounded-2xl bg-subtle p-3">
      <Text className="text-base font-t3-medium text-foreground">{headline}</Text>
      {access.reason ? (
        <Text className="text-sm text-foreground-muted">{access.reason}</Text>
      ) : null}
    </View>
  );
}

/**
 * Sign-in: open the page, then Done or Dismiss. Spend: Approve (after a confirmation) or Deny.
 * The same answers the web's approval cards send.
 */
function AccessButtons({ environmentId, item, busy, setBusy, onDone, onError }: CardContext) {
  const answer = useAtomCommand(serverEnvironment.agentApprovalsAnswer, { reportFailure: false });
  const access = item.access!;
  const send = async (input: AgentApprovalAnswerInput, result: string) => {
    setBusy(true);
    const outcome = await answer({ environmentId, input });
    setBusy(false);
    if (failed(outcome)) onError("Could not send that. It may have been answered already.");
    else onDone(result);
  };
  if (access.kind === "sign-in") {
    const url = access.url;
    return (
      <>
        {url ? (
          <ActionButton
            label="Open Page"
            accessibilityLabel={`Open the sign-in page for ${item.title}`}
            disabled={busy}
            onPress={() =>
              void Linking.openURL(url).catch(() => onError("Could not open the page."))
            }
          />
        ) : null}
        <ActionButton
          label="Done"
          accessibilityLabel={`Done: ${item.title}`}
          disabled={busy}
          onPress={() =>
            void send({ _tag: "sign_in", id: access.requestId, decision: "done" }, "Done")
          }
        />
        <ActionButton
          label="Dismiss"
          accessibilityLabel={`Dismiss: ${item.title}`}
          disabled={busy}
          onPress={() =>
            void send({ _tag: "sign_in", id: access.requestId, decision: "dismiss" }, "Dismissed")
          }
        />
      </>
    );
  }
  const amount = accessAmount(access);
  const approveLabel = amount ? `Approve ${amount}` : "Approve";
  return (
    <>
      <ActionButton
        label={approveLabel}
        accessibilityLabel={`${approveLabel}: ${item.title}`}
        disabled={busy}
        onPress={() =>
          Alert.alert(
            amount ? `Approve spending ${amount}?` : "Approve this spend?",
            access.service ?? undefined,
            [
              { text: "Cancel", style: "cancel" },
              {
                text: "Approve",
                onPress: () =>
                  void send(
                    { _tag: "spend", id: access.requestId, decision: "approve" },
                    "Approved",
                  ),
              },
            ],
          )
        }
      />
      <ActionButton
        label="Deny"
        accessibilityLabel={`Deny: ${item.title}`}
        tone="danger"
        disabled={busy}
        onPress={() =>
          void send({ _tag: "spend", id: access.requestId, decision: "deny" }, "Denied")
        }
      />
    </>
  );
}

function ApprovalButtons({ environmentId, item, busy, setBusy, onDone, onError }: CardContext) {
  const request = item.request!;
  const choose = async (decision: ProviderApprovalDecision) => {
    setBusy(true);
    // Offline, the approval waits and sends on reconnect.
    const result = await sendOrQueueThreadAction({
      kind: "approval",
      environmentId,
      threadId: ThreadId.make(item.threadId!),
      requestId: request.id,
      decision,
      label: `Your approval for \u201c${item.title}\u201d`,
    });
    setBusy(false);
    if (result.status === "failed")
      onError("Could not send that. It may have been answered already.");
    else if (result.status === "queued") onDone(THREAD_ACTION_QUEUED_NOTICE);
    else onDone(approvalResult(decision));
  };
  return approvalChoices(request).map((option) => (
    <ActionButton
      key={option.decision}
      label={option.label}
      accessibilityLabel={`${option.label}: ${item.title}`}
      tone={approvalTone(option.decision)}
      disabled={busy}
      onPress={() => void choose(option.decision)}
    />
  ));
}

function AnswerForm({ environmentId, item, busy, setBusy, onDone, onError }: CardContext) {
  const questions = useMemo(() => questionsOf(item), [item]);
  const [drafts, setDrafts] = useState<Record<string, PendingUserInputDraftAnswer>>({});
  const answers = buildPendingUserInputAnswers(questions, drafts);
  const submit = async () => {
    if (!answers) return;
    setBusy(true);
    // Offline, the answer waits and sends on reconnect.
    const result = await sendOrQueueThreadAction({
      kind: "answer",
      environmentId,
      threadId: ThreadId.make(item.threadId!),
      requestId: item.request!.id,
      answers,
      label: `Your answer to \u201c${item.title}\u201d`,
    });
    setBusy(false);
    if (result.status === "failed")
      onError("Could not send your answer. It may have been answered already.");
    else if (result.status === "queued") onDone(THREAD_ACTION_QUEUED_NOTICE);
    else onDone("Answered");
  };
  return (
    <View className="gap-3">
      {questions.map((question) => {
        const draft = drafts[question.id];
        return (
          <View key={question.id} className="gap-2">
            <Text className="text-base text-foreground">{question.question}</Text>
            {question.options.length > 0 ? (
              <View accessibilityLabel={question.header} className="flex-row flex-wrap gap-2">
                {question.options.map((option) => {
                  const value = option.value ?? option.label;
                  const chosen = draft?.selectedOptionValues?.includes(value) ?? false;
                  return (
                    <Pressable
                      key={value}
                      accessibilityRole={question.multiSelect ? "checkbox" : "radio"}
                      accessibilityLabel={option.label}
                      accessibilityState={{ checked: chosen, disabled: busy }}
                      accessibilityHint={option.description}
                      disabled={busy}
                      onPress={() =>
                        setDrafts((current) => ({
                          ...current,
                          [question.id]: togglePendingUserInputOptionSelection(
                            question,
                            current[question.id],
                            value,
                          ),
                        }))
                      }
                      className={cn(
                        "min-h-11 justify-center rounded-full px-4 active:opacity-70",
                        chosen ? "bg-primary" : "bg-subtle",
                      )}
                    >
                      <Text
                        className={cn(
                          "text-sm font-t3-medium",
                          chosen ? "text-primary-foreground" : "text-foreground",
                        )}
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
            {question.allowCustomAnswer !== false || question.options.length === 0 ? (
              <TextInput
                accessibilityLabel={`Your answer: ${question.header}`}
                placeholder={
                  question.options.length > 0 ? "Or write your own answer" : "Your answer"
                }
                value={draft?.customAnswer ?? ""}
                editable={!busy}
                multiline
                onChangeText={(text) =>
                  setDrafts((current) => ({
                    ...current,
                    [question.id]: { ...current[question.id], customAnswer: text },
                  }))
                }
                className="min-h-11 rounded-2xl bg-subtle px-4 py-3 text-base text-foreground"
              />
            ) : null}
          </View>
        );
      })}
      <View className="flex-row">
        <ActionButton
          label={busy ? "Sending\u2026" : "Send Answer"}
          accessibilityLabel={`Send answer: ${item.title}`}
          tone="primary"
          disabled={busy || answers === null}
          onPress={() => void submit()}
        />
      </View>
    </View>
  );
}

function CheckInActions({ environmentId, item, busy, setBusy, onDone, onError }: CardContext) {
  const review = useAtomCommand(serverEnvironment.agentCheckInsReview, { reportFailure: false });
  const [redirecting, setRedirecting] = useState(false);
  const [note, setNote] = useState("");
  const submit = async (action: "approve" | "redirect" | "dismiss", text?: string) => {
    setBusy(true);
    const result = await review({
      environmentId,
      input: { id: item.checkInId!, action, ...(text ? { note: text } : {}) },
    });
    setBusy(false);
    if (failed(result)) onError("Could not save your review. It may have been reviewed already.");
    else
      onDone(
        action === "approve" ? "Approved" : action === "redirect" ? "Redirected" : "Dismissed",
      );
  };
  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap gap-2">
        <ActionButton
          label="Approve"
          accessibilityLabel={`Approve check-in: ${item.title}`}
          tone="primary"
          disabled={busy}
          onPress={() => void submit("approve")}
        />
        <ActionButton
          label="Redirect"
          accessibilityLabel={`Redirect: ${item.title}`}
          disabled={busy}
          onPress={() => setRedirecting((open) => !open)}
        />
        <ActionButton
          label="Dismiss"
          accessibilityLabel={`Dismiss check-in: ${item.title}`}
          disabled={busy}
          onPress={() => void submit("dismiss")}
        />
      </View>
      {redirecting ? (
        <View className="gap-2">
          <View className="overflow-hidden rounded-2xl bg-subtle">
            <FormField
              label="What should the agent do instead?"
              value={note}
              multiline
              maxLength={AGENT_CHECKIN_NOTE_MAX}
              disabled={busy}
              onChange={setNote}
            />
          </View>
          <View className="flex-row">
            <ActionButton
              label="Send Redirect"
              accessibilityLabel={`Send redirect: ${item.title}`}
              tone="primary"
              disabled={busy}
              onPress={() => {
                const checked = checkRedirectNote(note);
                if (!checked.ok) return onError("Write what the agent should do instead.");
                void submit("redirect", checked.note);
              }}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

function StopButton({ environmentId, item, busy, setBusy, onDone, onError }: CardContext) {
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  // The task's own conversation, or a helper's own; never the conversation a helper works for.
  const target = stopTarget(item)!;
  return (
    <ActionButton
      label={busy ? "Stopping\u2026" : "Stop"}
      accessibilityLabel={`Stop ${item.title}`}
      tone="danger"
      disabled={busy}
      onPress={async () => {
        setBusy(true);
        // Interrupts the run only; nothing is deleted, and a worktree with changes stays.
        const result = await interrupt({
          environmentId,
          input: { threadId: ThreadId.make(target) },
        });
        setBusy(false);
        if (failed(result)) onError("Could not stop it. Open the thread to stop it there.");
        else onDone("Stopped");
      }}
    />
  );
}

function CompletionButton({
  environmentId,
  item,
  busy,
  setBusy,
  onDone,
  onError,
  action,
}: CardContext & { readonly action: "complete" | "reopen" }) {
  const complete = useAtomCommand(serverEnvironment.agentTasksComplete, { reportFailure: false });
  const reopen = useAtomCommand(serverEnvironment.agentTasksReopen, { reportFailure: false });
  const completion = item.completion!;
  const label = action === "complete" ? "Mark Complete" : "Reopen";
  return (
    <ActionButton
      label={label}
      accessibilityLabel={`${label}: ${item.title}`}
      tone={action === "complete" ? "primary" : "neutral"}
      disabled={busy}
      onPress={async () => {
        setBusy(true);
        const input = { kind: completion.kind, id: completion.id };
        const result = await (action === "complete"
          ? complete({ environmentId, input })
          : reopen({ environmentId, input }));
        setBusy(false);
        if (failed(result)) onError("Could not save that. Try again.");
        else onDone(action === "complete" ? "Marked complete" : "Reopened");
      }}
    />
  );
}
