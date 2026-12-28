import { DecisionContext } from "./DecisionContext";
import type { DirectorItem, EnvironmentId, WorkspaceAgent } from "@t3tools/contracts";
import { itemModelLine, itemRunStatus } from "@t3tools/shared/director2Board";
import {
  ITEM_STATE_LABEL,
  answerChoices,
  canReply,
  evidenceChips,
  nameAgents,
  primaryAnswerKey,
  type AnswerChoice,
} from "@t3tools/shared/director2Board";
import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { showConfirmDialog } from "../../components/ConfirmDialogHost";
import { ThreadContextSnippet } from "../../components/ThreadContextSnippet";
import { cn } from "../../lib/cn";
import { AgentAvatar } from "../settings/AgentAvatar";
import { ActionButton } from "../settings/components/ActionButton";
import { ClampedText } from "../settings/components/ClampedText";
import { ageWords, itemActions, itemWhen } from "./director.logic";
import type { DirectorCommandRunner } from "./useDirector";

/**
 * One piece of the Director's work, as on the web Today and Work views: the agent on it, its state
 * and why, what proves it done, and the buttons that act on it here (Do it, Not now, the answers
 * to its question, Retry, Reassign, Open, Close, Cancel).
 */
export function DirectorItemCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: DirectorItem;
  readonly first: boolean;
  readonly agents: ReadonlyMap<string, WorkspaceAgent>;
  readonly names: ReadonlyMap<string, string>;
  readonly nowMs: number;
  readonly command: DirectorCommandRunner;
  /** Set while this is a suggestion waiting for a yes. */
  readonly suggestion: {
    readonly aside: boolean;
    readonly onNotNow: () => void;
    readonly onBringBack: () => void;
  } | null;
  readonly onWatch: (threadId: string) => void;
  readonly onOpen: (threadId: string) => void;
  /**
   * Set on work that stopped: Close takes the card off Today on every device. The item stays
   * stopped, and Retry still runs it again.
   */
  readonly onClose?: (() => void) | undefined;
}) {
  const { item, command } = props;
  const [reassigning, setReassigning] = useState(false);
  const [replying, setReplying] = useState(false);
  const [reply, setReply] = useState("");
  const [modelReason, setModelReason] = useState(false);
  const modelLine = itemModelLine(item);
  const agent = item.laneAgentId ? props.agents.get(item.laneAgentId) : undefined;
  const agentLabel = item.laneAgentId
    ? (props.names.get(item.laneAgentId) ?? "An agent")
    : "No agent yet";
  const busy = command.pending?.endsWith(`:${item.id}`) ? command.pending.split(":")[0]! : null;
  const locked = command.pending !== null;
  // Successes show at the top of the screen, since the card often moves once it worked.
  const error =
    command.notice?.tone === "error" && command.notice.key.endsWith(`:${item.id}`)
      ? command.notice.text
      : null;
  const actions = itemActions(item, props.suggestion);
  // "Your OK" is given by answering; while the question is something else it only confuses.
  const chips = evidenceChips(item).filter(
    (chip) =>
      chip.kind !== "owner_approval" ||
      item.state !== "needs_owner" ||
      item.questionKind === "confirm_done",
  );
  const state = ITEM_STATE_LABEL[item.state];
  // Close sends the cancel answer, so it is not offered twice; one answer leads.
  const choices = actions.includes("answer")
    ? answerChoices(item).filter((choice) => choice.key !== "cancel")
    : [];
  const cancelChoice = actions.includes("answer")
    ? answerChoices(item).find((choice) => choice.key === "cancel")
    : undefined;
  const primary = primaryAnswerKey(choices);
  // A question with no one-press answer: its button opens the answer box instead of sending.
  const answerInWords = choices.some((choice) => choice.needsNote);
  // Nothing ran yet on a suggestion waiting for a yes, so closing it needs no second ask.
  const closesSuggestion = props.suggestion !== null && !props.suggestion.aside;
  const answer = (choice: AnswerChoice) =>
    command.run(
      {
        _tag: "item.answer",
        itemId: item.id,
        decision: choice.decision,
        ...(choice.note ? { note: choice.note } : {}),
      },
      {
        key: `answer-${choice.key}:${item.id}`,
        success: choice.note ? "Sent your answer" : `${choice.label}: done`,
        failure: "Could not save your answer",
      },
    );
  const sendReply = async () => {
    const note = reply.trim();
    if (!note) return;
    const done = await answer({ key: "reply", decision: "retry", label: "Reply", note });
    if (done) {
      setReply("");
      setReplying(false);
    }
  };
  const reassign = async (laneAgentId: string | null) => {
    const done = await command.run(
      { _tag: "item.reassign", itemId: item.id, laneAgentId },
      {
        key: `reassign:${item.id}`,
        success: laneAgentId
          ? `Handed to ${props.names.get(laneAgentId) ?? "that agent"}`
          : "The Director will pick an agent",
        failure: "Could not reassign it",
      },
    );
    if (done) setReassigning(false);
  };
  return (
    <View
      accessibilityLabel={`${item.title}, ${state}`}
      className={props.first ? "gap-3 p-4" : "gap-3 border-t border-border-subtle p-4"}
    >
      <View className="flex-row items-start gap-3">
        {agent ? <AgentAvatar profile={agent.profile} size={32} /> : null}
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-lg font-t3-medium text-foreground" numberOfLines={3}>
            {item.title}
          </Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={2}>
            {agentLabel} · {itemRunStatus(item, props.nowMs)}
          </Text>
          {item.holdReason && <Text>{itemWhen(item, props.nowMs)}</Text>}
          {modelLine ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: modelReason }}
              accessibilityHint={modelLine.reason}
              onPress={() => setModelReason((open) => !open)}
              className="self-start active:opacity-70"
            >
              <Text className="text-sm text-foreground-muted">{modelLine.text}</Text>
              {modelReason ? (
                <Text className="text-sm text-foreground-muted">{modelLine.reason}</Text>
              ) : null}
            </Pressable>
          ) : null}
        </View>
        <Text
          className={cn(
            "text-sm font-t3-medium",
            item.state === "needs_owner" || item.state === "failed"
              ? "text-primary-text"
              : "text-foreground-muted",
          )}
        >
          {props.suggestion ? "Suggestion" : state}
        </Text>
      </View>
      {item.state === "needs_owner" && item.question ? (
        <ClampedText text={nameAgents(item.question, props.names)} lines={8} />
      ) : null}
      <ThreadContextSnippet
        threadTitle={item.threadTitle}
        latestAssistantPreview={item.latestAssistantPreview}
        dedupeAgainst={item.question}
      />
      <DecisionContext item={item} />
      {item.state === "needs_owner" && item.sourceClearedAt ? (
        <Text className="text-sm text-foreground-muted">
          The problem behind this looks gone. If you handled it, close it as handled.
        </Text>
      ) : null}
      {props.suggestion && item.spec ? <ClampedText text={item.spec} lines={4} /> : null}
      {item.lastError && item.state !== "done" ? (
        <Text className="text-sm text-danger-foreground">
          {nameAgents(item.lastError, props.names)}
        </Text>
      ) : null}
      {chips.length > 0 ? (
        <View accessibilityLabel="What proves it is done" className="flex-row flex-wrap gap-2">
          {chips.map((chip) => (
            <View
              key={`${chip.kind}:${chip.title}`}
              accessible
              accessibilityLabel={`${chip.label}${chip.met ? ", proved" : ", to prove"}: ${chip.title}`}
              className="rounded-full bg-subtle px-3 py-1"
            >
              <Text className="text-xs text-foreground-muted">
                {chip.met ? "✓ " : "○ "}
                {chip.label}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
      {item.attempts > 1 ? (
        <Text className="text-sm text-foreground-muted">
          Try {item.attempts} of {item.maxAttempts}
        </Text>
      ) : null}
      {item.dispatchAcceptedAt && item.state !== "done" ? (
        <Text className="text-sm text-foreground-muted">
          Started by you {ageWords(item.dispatchAcceptedAt, props.nowMs)?.toLowerCase() ?? ""}
        </Text>
      ) : null}
      {actions.length > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          {actions.includes("do-it") ? (
            <ActionButton
              label={busy === "dispatch" ? "Starting…" : "Do It"}
              accessibilityLabel={`Do it: ${item.title}`}
              tone="primary"
              disabled={locked}
              onPress={() =>
                void command.run(
                  { _tag: "item.dispatch", itemId: item.id },
                  {
                    key: `dispatch:${item.id}`,
                    success: `Started "${item.title}"`,
                    failure: "Could not start it",
                  },
                )
              }
            />
          ) : null}
          {actions.includes("not-now") && props.suggestion ? (
            <ActionButton
              label="Not Now"
              accessibilityLabel={`Not now: ${item.title}`}
              onPress={props.suggestion.onNotNow}
            />
          ) : null}
          {actions.includes("bring-back") && props.suggestion ? (
            <ActionButton
              label="Bring Back"
              accessibilityLabel={`Bring back: ${item.title}`}
              onPress={props.suggestion.onBringBack}
            />
          ) : null}
          {choices.map((choice) => {
            const button = (
              <ActionButton
                key={choice.key}
                label={busy === `answer-${choice.key}` ? "Saving…" : choice.label}
                accessibilityLabel={
                  choice.hint
                    ? `${choice.label}: ${item.title}. ${choice.hint}`
                    : `${choice.label}: ${item.title}`
                }
                tone={choice.key === primary ? "primary" : "neutral"}
                disabled={locked}
                onPress={() => (choice.needsNote ? setReplying(true) : void answer(choice))}
              />
            );
            return choice.hint ? (
              <View key={choice.key} className="items-center gap-0.5">
                {button}
                <Text className="text-xs text-foreground-muted" importantForAccessibility="no">
                  {choice.hint}
                </Text>
              </View>
            ) : (
              button
            );
          })}
          {actions.includes("answer") && canReply(item) && !answerInWords ? (
            <ActionButton
              label="Reply"
              accessibilityLabel={`Reply in your own words: ${item.title}`}
              disabled={locked}
              onPress={() => setReplying((open) => !open)}
            />
          ) : null}
          {actions.includes("retry") ? (
            <ActionButton
              label={busy === "retry" ? "Retrying…" : "Retry"}
              accessibilityLabel={`Retry ${item.title}`}
              tone={props.onClose ? "primary" : "neutral"}
              disabled={locked}
              onPress={() =>
                void command.run(
                  { _tag: "item.retry", itemId: item.id },
                  {
                    key: `retry:${item.id}`,
                    success: `"${item.title}" will run again`,
                    failure: "Could not retry it",
                  },
                )
              }
            />
          ) : null}
          {actions.includes("reassign") ? (
            <ActionButton
              label={busy === "reassign" ? "Moving…" : "Reassign"}
              accessibilityLabel={`Reassign ${item.title}`}
              disabled={locked}
              onPress={() => setReassigning((open) => !open)}
            />
          ) : null}
          {item.threadId && (
            <ActionButton
              label="Watch"
              accessibilityLabel={`Watch ${item.title}`}
              onPress={() => props.onWatch(item.threadId!)}
            />
          )}
          {actions.includes("open") && item.threadId ? (
            <ActionButton
              label="Open"
              accessibilityLabel={`Open ${item.title}`}
              onPress={() => props.onOpen(item.threadId!)}
            />
          ) : null}
          {cancelChoice ? (
            <ActionButton
              label={busy === `answer-${cancelChoice.key}` ? "Closing…" : "Close"}
              accessibilityLabel={`Close ${item.title}`}
              disabled={locked}
              onPress={() => void answer({ ...cancelChoice, label: "Close" })}
            />
          ) : null}
          {item.state === "failed" && props.onClose ? (
            <ActionButton
              label="Close"
              accessibilityLabel={`Close ${item.title}`}
              onPress={props.onClose}
            />
          ) : null}
          {actions.includes("cancel") && closesSuggestion ? (
            <ActionButton
              label={busy === "cancel" ? "Closing…" : "Close"}
              accessibilityLabel={`Close ${item.title}`}
              disabled={locked}
              onPress={() =>
                void command.run(
                  { _tag: "item.cancel", itemId: item.id },
                  {
                    key: `cancel:${item.id}`,
                    success: `Closed "${item.title}"`,
                    failure: "Could not close it",
                  },
                )
              }
            />
          ) : null}
          {actions.includes("cancel") && !closesSuggestion ? (
            <ActionButton
              label={busy === "cancel" ? "Cancelling…" : "Cancel"}
              accessibilityLabel={`Cancel ${item.title}`}
              tone="danger"
              disabled={locked}
              onPress={() =>
                showConfirmDialog({
                  title: `Cancel "${item.title}"?`,
                  message: "Work it already did is kept.",
                  confirmText: "Cancel It",
                  cancelText: "Keep It",
                  destructive: true,
                  onConfirm: () =>
                    void command.run(
                      { _tag: "item.cancel", itemId: item.id },
                      {
                        key: `cancel:${item.id}`,
                        success: `Cancelled "${item.title}"`,
                        failure: "Could not cancel it",
                      },
                    ),
                })
              }
            />
          ) : null}
        </View>
      ) : null}
      {replying ? (
        <View className="gap-2">
          <TextInput
            accessibilityLabel={`Your answer to ${item.title}`}
            className="min-h-20 rounded-2xl bg-subtle px-4 py-3 text-base text-foreground"
            multiline
            autoFocus
            maxLength={4000}
            placeholder="Your answer. The agent runs again with it."
            value={reply}
            onChangeText={setReply}
            textAlignVertical="top"
          />
          <View className="flex-row gap-2">
            <ActionButton
              label={
                busy === "answer-reply"
                  ? "Sending…"
                  : answerInWords
                    ? "Answer and Continue"
                    : "Send"
              }
              accessibilityLabel={`Send your answer to ${item.title}`}
              tone="primary"
              disabled={locked || reply.trim().length === 0}
              onPress={() => void sendReply()}
            />
            <ActionButton label="Not Now" onPress={() => setReplying(false)} />
          </View>
        </View>
      ) : null}
      {reassigning ? (
        <View className="gap-2">
          <Text className="text-sm text-foreground-muted">Hand it to</Text>
          <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
            {[
              { id: null, label: "Let the Director pick" },
              ...[...props.agents.values()].map((member) => ({
                id: member.profile.id,
                label: props.names.get(member.profile.id) ?? "An agent",
              })),
            ].map((choice) => {
              const chosen = (item.laneAgentId ?? null) === choice.id;
              return (
                <Pressable
                  key={choice.id ?? "director"}
                  accessibilityRole="radio"
                  accessibilityLabel={choice.label}
                  accessibilityState={{ checked: chosen, disabled: locked }}
                  disabled={locked || chosen}
                  onPress={() => void reassign(choice.id)}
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
                    {choice.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
