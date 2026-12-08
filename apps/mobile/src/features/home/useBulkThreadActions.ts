import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  describeBulkThreadOutcome,
  runBulkThreadAction,
  type BulkThreadSummary,
} from "@t3tools/shared/bulkThreadActions";
import * as Cause from "effect/Cause";
import * as Haptics from "expo-haptics";
import { useCallback } from "react";
import { Alert } from "react-native";

import { showUndoNotice } from "../../components/UndoNotice";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { refreshArchivedThreadsForEnvironment } from "../archive/useArchivedThreadSnapshots";
import {
  bulkThreadPrecheck,
  type BulkThreadCapabilities,
  type HomeBulkAction,
} from "./bulk-thread-selection";

export function bulkThreadCapabilities(thread: EnvironmentThreadShell): BulkThreadCapabilities {
  const capabilities = appAtomRegistry.get(environmentServerConfigsAtom).get(thread.environmentId)
    ?.environment.capabilities;
  return {
    settlement: capabilities?.threadSettlement === true,
    snooze: capabilities?.threadSnooze === true,
    readTracking: capabilities?.threadVisitedTracking === true,
  };
}

const failureOf = (result: { readonly _tag: string; readonly cause?: unknown }) => {
  if (result._tag !== "Failure") return null;
  const error = Cause.squash(result.cause as Cause.Cause<unknown>);
  return {
    error:
      error instanceof Error && error.message.trim().length > 0
        ? error.message
        : "Its server didn't accept the change. Reconnect and try again.",
  };
};

/**
 * Runs one of Home's selection-bar actions on every selected thread, each on its own server,
 * and reports what changed. Rows that changed or already were in that state leave the
 * selection; failures stay selected. Resolves to the keys to drop from the selection.
 */
export function useBulkThreadActions() {
  const visit = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const settle = useAtomCommand(threadEnvironment.settle, { reportFailure: false });
  const unsettle = useAtomCommand(threadEnvironment.unsettle, { reportFailure: false });
  const snooze = useAtomCommand(threadEnvironment.snooze, { reportFailure: false });
  const unsnooze = useAtomCommand(threadEnvironment.unsnooze, { reportFailure: false });
  const archive = useAtomCommand(threadEnvironment.archive, { reportFailure: false });
  const interrupt = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });

  return useCallback(
    async (
      action: HomeBulkAction,
      threads: ReadonlyArray<EnvironmentThreadShell>,
      options: { readonly snoozedUntil?: string } = {},
    ): Promise<ReadonlyArray<string>> => {
      const byKey = new Map(
        threads.map((thread) => [scopedThreadKey(thread.environmentId, thread.id), thread]),
      );
      const now = new Date().toISOString();
      const changed: EnvironmentThreadShell[] = [];
      const summary: BulkThreadSummary = await runBulkThreadAction(
        [...byKey.keys()],
        async (key) => {
          const thread = byKey.get(key);
          if (!thread) return { error: "The thread is no longer in the list." };
          const precheck = bulkThreadPrecheck(action, thread, bulkThreadCapabilities(thread), now);
          if (precheck !== null) return precheck;
          const target = { environmentId: thread.environmentId };
          const threadId = thread.id;
          let failure: { readonly error: string } | null;
          switch (action) {
            case "read": {
              const latest =
                appAtomRegistry
                  .get(environmentThreadShells.threadShellsAtom)
                  .find(
                    (item) => item.id === threadId && item.environmentId === thread.environmentId,
                  ) ?? thread;
              failure = failureOf(
                await visit({
                  ...target,
                  input: {
                    threadId,
                    visitedAt: latest.updatedAt,
                    manualUnreadAt: latest.manualUnreadAt,
                  },
                }),
              );
              break;
            }
            case "settle":
              failure = failureOf(await settle({ ...target, input: { threadId } }));
              break;
            case "snooze":
              if (options.snoozedUntil === undefined) return { error: "No wake time was chosen." };
              failure = failureOf(
                await snooze({
                  ...target,
                  input: { threadId, snoozedUntil: options.snoozedUntil },
                }),
              );
              break;
            case "archive":
              failure = failureOf(await archive({ ...target, input: { threadId } }));
              if (failure === null) refreshArchivedThreadsForEnvironment(thread.environmentId);
              break;
            case "stop":
              // Interrupts the run only; nothing is deleted and queued messages stay held.
              failure = failureOf(await interrupt({ ...target, input: { threadId } }));
              break;
          }
          if (failure !== null) return failure;
          changed.push(thread);
          return "done";
        },
      );
      const outcome = describeBulkThreadOutcome(action, summary);
      if (outcome.type === "error") {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        Alert.alert(outcome.title, outcome.description);
      } else {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        showUndoNotice(
          outcome.title,
          undoFor(action, changed, {
            // reason "user" keeps a restored thread active until real activity moves it.
            unsettle: (thread) =>
              unsettle({
                environmentId: thread.environmentId,
                input: { threadId: thread.id, reason: "user" },
              }),
            unsnooze: (thread) =>
              unsnooze({
                environmentId: thread.environmentId,
                input: { threadId: thread.id, reason: "user" },
              }),
          }),
          outcome.description,
        );
      }
      return [...summary.succeeded, ...summary.skipped];
    },
    [archive, interrupt, settle, snooze, unsettle, unsnooze, visit],
  );
}

/** Settle and snooze can be taken back from the notice; the other actions have their own way back. */
function undoFor(
  action: HomeBulkAction,
  changed: ReadonlyArray<EnvironmentThreadShell>,
  restore: {
    readonly unsettle: (thread: EnvironmentThreadShell) => Promise<{ readonly _tag: string }>;
    readonly unsnooze: (thread: EnvironmentThreadShell) => Promise<{ readonly _tag: string }>;
  },
): (() => Promise<void>) | undefined {
  if (changed.length === 0 || (action !== "settle" && action !== "snooze")) return undefined;
  return async () => {
    const results = await Promise.all(
      changed.map((thread) =>
        action === "settle" ? restore.unsettle(thread) : restore.unsnooze(thread),
      ),
    );
    const failed = results.filter((result) => result._tag === "Failure").length;
    if (failed > 0) {
      throw new Error(`${failed} of ${changed.length} couldn't be restored.`);
    }
  };
}
