import { useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import * as Cause from "effect/Cause";
import * as Haptics from "expo-haptics";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadAttentionUnread } from "@t3tools/client-runtime/state/thread-attention";
import { appAtomRegistry } from "../../state/atom-registry";
import { useServerConfigs } from "../../state/entities";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { showUndoNotice } from "../../components/UndoNotice";

export function useThreadReadAction(thread: EnvironmentThreadShell | null) {
  const visit = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const pending = useRef(false);
  const key = thread ? `${thread.environmentId}:${thread.id}` : "none";
  const [optimistic, setOptimistic] = useState<{ key: string; unread: boolean } | null>(null);
  const unread =
    optimistic?.key === key ? optimistic.unread : thread ? threadAttentionUnread(thread) : false;
  const configs = useServerConfigs();
  const capability = thread
    ? configs.get(thread.environmentId)?.environment.capabilities
    : undefined;
  const supported =
    !!thread?.latestUserMessageAt &&
    capability?.threadVisitedTracking === true &&
    (capability.threadManualUnread === true || !!thread?.latestRun?.completedAt);
  useEffect(() => {
    if (
      optimistic &&
      (optimistic.key !== key ||
        (thread !== null && optimistic.unread === threadAttentionUnread(thread)))
    )
      setOptimistic(null);
  }, [thread, key, optimistic]);
  const change = async (nextUnread: boolean, undo = false) => {
    if (!thread || pending.current || !supported) return;
    pending.current = true;
    setOptimistic({ key, unread: nextUnread });
    try {
      const latest =
        appAtomRegistry
          .get(environmentThreadShells.threadShellsAtom)
          .find((item) => item.id === thread.id && item.environmentId === thread.environmentId) ??
        thread;
      const result = nextUnread
        ? await markUnread({ environmentId: thread.environmentId, input: { threadId: thread.id } })
        : await visit({
            environmentId: thread.environmentId,
            input: {
              threadId: thread.id,
              visitedAt: latest.updatedAt,
              ...(capability?.threadManualUnread ? { manualUnreadAt: latest.manualUnreadAt } : {}),
            },
          });
      if (result._tag === "Failure") throw Cause.squash(result.cause);
      void Haptics.selectionAsync();
      if (!undo)
        showUndoNotice(nextUnread ? "Marked Unread" : "Marked Read", () =>
          change(!nextUnread, true),
        );
    } catch (error) {
      setOptimistic(null);
      if (undo) throw error;
      Alert.alert(
        "Could Not Change Read Status",
        error instanceof Error ? error.message : "Reconnect and try again.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Retry",
            onPress: () => {
              void change(nextUnread);
            },
          },
        ],
      );
    } finally {
      pending.current = false;
    }
  };
  return {
    unread,
    supported,
    toggle: () => {
      void change(!unread);
    },
  };
}
