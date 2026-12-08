import * as NodeCrypto from "node:crypto";

import type { EnvironmentId } from "@t3tools/contracts";
import type {
  RelayAgentActivityAggregateRow,
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelaySummaryAlertRequest,
} from "@t3tools/contracts/relay";
import { buildAgentAwarenessDeepLink } from "@t3tools/shared/agentAwareness";
import {
  notificationSubtitle,
  threadNotificationText,
} from "@t3tools/shared/threadNotificationText";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import type { ApnsNotificationPayload } from "./apnsDeliveryJobs.ts";

export function isTerminalPhase(state: RelayAgentActivityState): boolean {
  return state.phase === "completed" || state.phase === "failed";
}

// Rows are only removed when their environment publishes a terminal state. An
// environment that dies mid-run (machine off, process killed) never does, so
// without an age cutoff its threads inflate activeCount forever. Actively
// running phases expire quickly; waiting phases can legitimately sit for hours
// while a user ignores an approval prompt, so they get a longer window. The
// underlying database row is left in place: a late publish for the thread
// refreshes updatedAt and the row becomes visible again.
const RUNNING_AGENT_ACTIVITY_ROW_TTL_MS = 2 * 60 * 60 * 1_000;
const WAITING_AGENT_ACTIVITY_ROW_TTL_MS = 24 * 60 * 60 * 1_000;

export function agentActivityExpiresAt(
  state: Pick<RelayAgentActivityState, "phase" | "updatedAt">,
): number {
  const updatedAtMs = Option.match(DateTime.make(state.updatedAt), {
    onNone: () => Number.NaN,
    onSome: (dt) => dt.epochMilliseconds,
  });
  if (Number.isNaN(updatedAtMs)) {
    return Number.NaN;
  }
  const ttlMs =
    state.phase === "running" || state.phase === "starting"
      ? RUNNING_AGENT_ACTIVITY_ROW_TTL_MS
      : WAITING_AGENT_ACTIVITY_ROW_TTL_MS;
  return updatedAtMs + ttlMs;
}

export function isExpiredAgentActivityState(
  state: RelayAgentActivityState,
  nowMs: number,
): boolean {
  const expiresAt = agentActivityExpiresAt(state);
  return !Number.isFinite(expiresAt) || nowMs > expiresAt;
}

const MAX_SUMMARY_TEXT_LENGTH = 120;
const MAX_STATUS_TEXT_LENGTH = 40;
const MAX_DEEP_LINK_LENGTH = 512;
// The Live Activity banner (lock screen / Notification Center) renders up to
// five rows; the expanded Dynamic Island shows the top three of these.
export const MAX_ACTIVITY_ROWS = 5;

function truncateText(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return trimmed.slice(0, maxLength - 3).trimEnd() + "...";
}

function sanitizeDeepLink(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return "/";
  }
  return truncateText(trimmed, MAX_DEEP_LINK_LENGTH);
}

export function sanitizeAgentActivityAggregateRow(
  row: RelayAgentActivityAggregateRow,
): RelayAgentActivityAggregateRow {
  return {
    ...row,
    projectTitle: truncateText(row.projectTitle, MAX_SUMMARY_TEXT_LENGTH),
    threadTitle: truncateText(row.threadTitle, MAX_SUMMARY_TEXT_LENGTH),
    modelTitle: truncateText(row.modelTitle, MAX_SUMMARY_TEXT_LENGTH),
    status: truncateText(row.status, MAX_STATUS_TEXT_LENGTH),
    deepLink: sanitizeDeepLink(row.deepLink),
  };
}

export function sanitizeAgentActivityAggregateState(
  aggregate: RelayAgentActivityAggregateState,
): RelayAgentActivityAggregateState {
  return {
    ...aggregate,
    title: truncateText(aggregate.title, MAX_SUMMARY_TEXT_LENGTH),
    subtitle: truncateText(aggregate.subtitle, MAX_SUMMARY_TEXT_LENGTH),
    activities: aggregate.activities
      .slice(0, MAX_ACTIVITY_ROWS)
      .map(sanitizeAgentActivityAggregateRow),
  };
}

export function sanitizeApnsNotificationPayload(
  notification: ApnsNotificationPayload,
): ApnsNotificationPayload {
  return {
    ...notification,
    title: truncateText(notification.title, MAX_SUMMARY_TEXT_LENGTH),
    body: truncateText(notification.body, MAX_SUMMARY_TEXT_LENGTH),
    deepLink: sanitizeDeepLink(notification.deepLink),
  };
}

/**
 * The alert body for one thread: what happened, plus the project when it adds
 * something ("Finished · workbench"). The thread title is the alert title, so a
 * project that only repeats it is left out. Phases that never alert fall back to
 * the row's short status.
 */
export function alertBodyForActivity(
  row: Pick<
    RelayAgentActivityAggregateRow,
    "phase" | "status" | "projectTitle" | "threadTitle" | "usageLimited"
  >,
): string {
  const label =
    row.phase === "failed" && row.usageLimited === true
      ? threadNotificationText({ kind: "limited" }).label
      : row.phase === "completed" ||
          row.phase === "failed" ||
          row.phase === "waiting_for_input" ||
          row.phase === "waiting_for_approval"
        ? threadNotificationText({ kind: row.phase }).label
        : row.status;
  return notificationSubtitle(label, row.projectTitle, row.threadTitle);
}

// APNs rejects a longer `apns-collapse-id`. The server's collapse ids are ASCII.
const MAX_APNS_COLLAPSE_ID_LENGTH = 64;

/**
 * A short digest of the environment goes first, so cutting a long collapse id to fit can never
 * drop the part that keeps two environments' alerts from replacing each other.
 */
export function summaryCollapseId(environmentId: string, collapseId: string): string {
  const environment = NodeCrypto.createHash("sha256")
    .update(environmentId)
    .digest("hex")
    .slice(0, 12);
  return `${environment}:${collapseId}`.slice(0, MAX_APNS_COLLAPSE_ID_LENGTH);
}

/**
 * The alert for a summary of an environment's agents (the morning brief, the agents headline).
 * It carries the same keys as a thread alert, so a tap opens `threadId` when there is one and
 * just the app otherwise. The collapse id is per environment, so two linked machines' headlines
 * do not replace each other.
 */
export function notificationForSummary(input: {
  readonly environmentId: EnvironmentId;
  readonly alert: RelaySummaryAlertRequest;
}): ApnsNotificationPayload {
  const threadId = input.alert.threadId ?? null;
  return sanitizeApnsNotificationPayload({
    title: input.alert.title,
    body: input.alert.body,
    environmentId: input.environmentId,
    threadId: threadId ?? "",
    deepLink:
      threadId === null
        ? "/"
        : buildAgentAwarenessDeepLink({ environmentId: input.environmentId, threadId }),
    collapseId: summaryCollapseId(input.environmentId, input.alert.collapseId),
  });
}

export function notificationForActivity(
  row: RelayAgentActivityAggregateRow,
): ApnsNotificationPayload {
  const activity = sanitizeAgentActivityAggregateRow(row);
  return sanitizeApnsNotificationPayload({
    title: activity.threadTitle,
    body: alertBodyForActivity(activity),
    environmentId: activity.environmentId,
    threadId: activity.threadId,
    deepLink: activity.deepLink,
    phase: activity.phase,
    updatedAt: activity.updatedAt,
    ...(activity.requestId === undefined ? {} : { requestId: activity.requestId }),
  });
}
