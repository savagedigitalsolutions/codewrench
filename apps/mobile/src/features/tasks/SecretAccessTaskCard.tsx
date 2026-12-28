import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { TASK_NEED_LABEL } from "@t3tools/client-runtime/operations/agent-tasks";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/AppText";
import { ThreadContextSnippet } from "../../components/ThreadContextSnippet";
import { useThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ActionButton } from "../settings/components/ActionButton";
import { ClampedText } from "../settings/components/ClampedText";
import { mobileTaskActions, taskWhen, type TaskRow } from "./tasks.logic";

type SecretUseDecision = "allow_once" | "allow_task" | "deny";

/**
 * Dedicated mobile task card for `secret_use` (saved-key permission) approvals.
 * Dispatches `secret_use` decisions (`allow_once`, `allow_task`, `deny`) directly via
 * `serverEnvironment.agentApprovalsAnswer` without exposing or typing secret values on mobile.
 */
export function SecretAccessTaskCard(props: {
  readonly row: TaskRow;
  readonly first: boolean;
  readonly now: number;
  readonly agentName: string | null;
  readonly result: string | null;
  readonly onHandled: (result: string) => void;
  readonly onOpen: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  readonly onNotNow?: (() => void) | undefined;
  readonly onBringBack?: (() => void) | undefined;
}) {
  const { item, environmentId } = props.row;
  const access = item.access;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = useAtomCommand(serverEnvironment.agentApprovalsAnswer, { reportFailure: false });
  const actions = props.result ? [] : mobileTaskActions(item);
  const showNotNow = !props.result && item.section === "needs-you" && Boolean(props.onNotNow);
  const showBringBack = !props.result && item.section === "needs-you" && Boolean(props.onBringBack);
  const owner = props.agentName ?? item.ownerLabel ?? (item.agentId ? "Agent" : "Thread");
  const when = taskWhen(item, props.now);
  const subtitle = [owner, when, props.row.environmentLabel].filter(Boolean).join(" \u00b7 ");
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

  const submit = async (decision: SecretUseDecision, resultLabel: string) => {
    if (!access || busy || props.result) return;
    setBusy(true);
    setError(null);
    const outcome = await answer({
      environmentId,
      input: { _tag: "secret_use", id: access.requestId, decision },
    });
    setBusy(false);
    if (outcome._tag === "Failure") {
      setError("Could not send that decision. The request may have expired or been answered.");
      return;
    }
    props.onHandled(resultLabel);
  };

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
      {!props.result && access ? (
        <View className="gap-1 rounded-xl bg-subtle p-3">
          {access.service ? (
            <Text className="text-sm font-t3-medium text-foreground">Key · {access.service}</Text>
          ) : null}
          {access.reason ? <ClampedText text={access.reason} lines={4} /> : null}
        </View>
      ) : null}
      {actions.length > 0 || showNotNow || showBringBack ? (
        <View className="flex-row flex-wrap gap-2">
          {actions.includes("access") && access ? (
            <>
              <ActionButton
                label="Allow Once"
                accessibilityLabel={`Allow Once: ${item.title}`}
                tone="primary"
                disabled={busy}
                onPress={() => void submit("allow_once", "Allowed Once")}
              />
              <ActionButton
                label="Allow for This Task"
                accessibilityLabel={`Allow for This Task: ${item.title}`}
                tone="neutral"
                disabled={busy}
                onPress={() => void submit("allow_task", "Allowed for This Task")}
              />
              <ActionButton
                label="Deny"
                accessibilityLabel={`Deny: ${item.title}`}
                tone="danger"
                disabled={busy}
                onPress={() => void submit("deny", "Denied")}
              />
            </>
          ) : null}
          {actions.includes("open") && threadId !== null ? (
            <ActionButton
              label="Open"
              accessibilityLabel={`Open ${item.title}`}
              tone="neutral"
              onPress={() => props.onOpen(environmentId, ThreadId.make(threadId))}
            />
          ) : null}
          {showNotNow && props.onNotNow ? (
            <ActionButton
              label="Not Now"
              accessibilityLabel={`Not now: ${item.title}`}
              tone="neutral"
              disabled={busy}
              onPress={props.onNotNow}
            />
          ) : null}
          {showBringBack && props.onBringBack ? (
            <ActionButton
              label="Bring Back"
              accessibilityLabel={`Bring back: ${item.title}`}
              tone="neutral"
              disabled={busy}
              onPress={props.onBringBack}
            />
          ) : null}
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
