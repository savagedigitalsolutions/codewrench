import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";

import { showUndoNotice } from "../components/UndoNotice";
import { appAtomRegistry } from "./atom-registry";
import { threadOutboxRetryDelayMs } from "./thread-outbox-model";
import {
  describeDroppedThreadActions,
  drainQueuedThreadActions,
  isQueuedThreadActionExpired,
  isThreadActionEnvironmentConnected,
  loadThreadActionOutbox,
  removeQueuedThreadActions,
  sendQueuedThreadAction,
  threadActionOutboxAtom,
  type QueuedThreadAction,
} from "./thread-action-outbox";
import { useWorkspaceEnvironments } from "./workspace";

const draining = new Set<EnvironmentId>();
const attempts = new Map<EnvironmentId, number>();
const retryTimers = new Map<EnvironmentId, ReturnType<typeof setTimeout>>();

function drainEnvironment(environmentId: EnvironmentId): void {
  draining.add(environmentId);
  void drainQueuedThreadActions({
    actions: appAtomRegistry.get(threadActionOutboxAtom),
    environmentId,
    now: Date.now,
    send: sendQueuedThreadAction,
  })
    .then((result) => {
      // Cleared before the removal below starts the next pass.
      draining.delete(environmentId);
      removeQueuedThreadActions(result.removed);
      const notice = describeDroppedThreadActions(result);
      if (notice) showUndoNotice(notice);
      if (!result.unreachable) {
        attempts.delete(environmentId);
        return;
      }
      // Connected, yet the send could not get through: back off and try again.
      const attempt = (attempts.get(environmentId) ?? 0) + 1;
      attempts.set(environmentId, attempt);
      retryTimers.set(
        environmentId,
        setTimeout(() => {
          retryTimers.delete(environmentId);
          drainThreadActionOutbox();
        }, threadOutboxRetryDelayMs(attempt)),
      );
    })
    .catch((error: unknown) => {
      draining.delete(environmentId);
      console.warn("[thread-action-outbox] drain failed", error);
    });
}

/** One pass: drop stale actions, then start a drain for each connected environment. */
function drainThreadActionOutbox(
  actions: ReadonlyArray<QueuedThreadAction> = appAtomRegistry.get(threadActionOutboxAtom),
  isConnected: (environmentId: EnvironmentId) => boolean = isThreadActionEnvironmentConnected,
): void {
  if (actions.length === 0) return;
  const now = Date.now();
  // Expire everywhere, including environments that are gone or switched off.
  const expired = actions.filter((action) => isQueuedThreadActionExpired(action, now));
  if (expired.length > 0) {
    removeQueuedThreadActions(expired);
    const notice = describeDroppedThreadActions({ rejected: [], expired });
    if (notice) showUndoNotice(notice);
  }
  for (const environmentId of new Set(actions.map((action) => action.environmentId))) {
    if (!isConnected(environmentId)) {
      // A reconnect starts a fresh try instead of waiting out an old backoff.
      attempts.delete(environmentId);
      clearTimeout(retryTimers.get(environmentId));
      retryTimers.delete(environmentId);
      continue;
    }
    if (draining.has(environmentId) || retryTimers.has(environmentId)) continue;
    drainEnvironment(environmentId);
  }
}

/**
 * Sends queued approvals, answers, Settle and Snooze for each environment,
 * oldest first, once it is connected. Actions older than a day are dropped
 * unsent; anything dropped is named in one short notice.
 */
export function useThreadActionOutboxDrain(): void {
  const actions = useAtomValue(threadActionOutboxAtom);
  const environments = useWorkspaceEnvironments();

  useEffect(() => {
    void loadThreadActionOutbox();
  }, []);

  useEffect(() => {
    drainThreadActionOutbox(actions, (environmentId) =>
      environments.some(
        (environment) =>
          environment.environmentId === environmentId &&
          environment.connectionState === "connected",
      ),
    );
  }, [actions, environments]);
}
