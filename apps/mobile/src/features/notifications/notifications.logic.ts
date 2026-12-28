import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isDirectorWorkerThread,
  type AgentApproval,
  type EnvironmentId,
  type InboxState,
  type ThreadId,
} from "@t3tools/contracts";
import { directorNoticeTarget, titleCaseLabel } from "@t3tools/shared/calmInbox";
import type { DirectorNeed } from "@t3tools/shared/director2Board";
import {
  bellSignature,
  isBellEntryRead,
  threadBellIdentity,
  type InboxOp,
} from "@t3tools/shared/inboxState";
import {
  decideThreadNotification,
  minuteOfDay,
  parseClockMinutes,
  runDurationSeconds,
  threadMutedOnDevice,
} from "@t3tools/shared/threadNotificationPolicy";
import {
  assistantTextFromLatestMessage,
  threadNotificationText,
  type ThreadNotificationKind,
} from "@t3tools/shared/threadNotificationText";
import * as DateTime from "effect/DateTime";
import type { Preferences } from "../../persistence/mobile-preferences";
import { resolveThreadListV2Status } from "../threads/threadListV2";

export interface MobileNotice {
  readonly environmentId: EnvironmentId;
  /** The same key and signature used by the web bell. */
  readonly key: string;
  readonly signature: string;
  readonly eventSignature: string;
  readonly source: "thread" | "director" | "approval";
  readonly label: string;
  readonly title: string;
  readonly excerpt: string | null;
  readonly at: string;
  readonly unread: boolean;
  readonly thread?: EnvironmentThreadShell;
  readonly kind?: ThreadNotificationKind;
  readonly approvalTag?: AgentApproval["_tag"];
  readonly threadId?: ThreadId | null;
}

type NoticeNavigationTarget =
  | {
      readonly screen: "Thread";
      readonly params: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
    }
  | {
      readonly screen: "Director";
      readonly params: {
        readonly environmentId: EnvironmentId;
        readonly focusDecisionKey?: string;
        readonly focusNonce?: number;
      };
    }
  | {
      readonly screen: "Tasks";
      readonly params: { readonly environmentId: EnvironmentId };
    };

/**
 * Resolves where tapping a notification routes:
 * - Thread notices open their thread directly.
 * - Director notices open Director for that environment.
 * - Approval notices (`spend`, `secret_use`, `sign_in`) open Director when enabled (where
 *   interactive approval controls, thread context, and "Open Thread" live) or Tasks otherwise
 *   (where every approval kind—including saved-key `secret_use`—is answerable in place).
 */
export function resolveNoticeNavigation(
  notice: MobileNotice,
  options: { readonly hasDirector: boolean },
): NoticeNavigationTarget {
  if (notice.thread) {
    return {
      screen: "Thread",
      params: {
        environmentId: notice.environmentId,
        threadId: notice.thread.id,
      },
    };
  }
  if (notice.source === "director") {
    const focusDecisionKey = directorNoticeTarget(notice.key);
    return {
      screen: "Director",
      params: {
        environmentId: notice.environmentId,
        ...(focusDecisionKey ? { focusDecisionKey } : {}),
      },
    };
  }
  if (notice.source === "approval") {
    if (options.hasDirector) {
      const focusDecisionKey = directorNoticeTarget(notice.key);
      return {
        screen: "Director",
        params: {
          environmentId: notice.environmentId,
          ...(focusDecisionKey ? { focusDecisionKey } : {}),
        },
      };
    }
    return {
      screen: "Tasks",
      params: { environmentId: notice.environmentId },
    };
  }
  return {
    screen: "Tasks",
    params: { environmentId: notice.environmentId },
  };
}

export const noticeKey = (notice: Pick<MobileNotice, "environmentId" | "key">) =>
  JSON.stringify([notice.environmentId, notice.key]);

export function threadNotices(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  inbox: InboxState,
): MobileNotice[] {
  return threads.flatMap((thread) => {
    if (
      thread.archivedAt !== null ||
      isDirectorWorkerThread(thread.id) ||
      thread.lineage.relationshipToParent === "subagent"
    )
      return [];
    const status = resolveThreadListV2Status(thread);
    const kind =
      status === "approval"
        ? "waiting_for_approval"
        : status === "input"
          ? "waiting_for_input"
          : status === "limited"
            ? "limited"
            : status === "failed"
              ? "failed"
              : status === "ready" && thread.latestRun?.status === "completed"
                ? "completed"
                : null;
    if (kind === null) return [];
    const text = threadNotificationText(
      {
        kind,
        assistantText: assistantTextFromLatestMessage(thread.source.latestVisibleMessage),
        errorText: thread.runtime?.lastError,
        usageLimitResetAt: thread.runtime?.usageLimitResetAt,
      },
      { nowMs: Date.now() },
    );
    const runAt = thread.latestRun?.completedAt ?? thread.latestRun?.startedAt ?? thread.updatedAt;
    const asked = thread.source.pendingRuntimeRequest;
    const identity = threadBellIdentity({
      runId: thread.latestRun?.runId,
      status,
      runAt,
      request: asked ? { id: asked.id, at: DateTime.formatIso(asked.createdAt) } : null,
    });
    const { signature, at } = identity;
    return [
      {
        environmentId: thread.environmentId,
        key: thread.id,
        signature,
        eventSignature: signature,
        source: "thread" as const,
        label: titleCaseLabel(text.label),
        title: thread.title,
        excerpt: text.isFallback ? null : text.excerpt,
        at,
        thread,
        kind,
        unread: !isBellEntryRead(inbox, { key: thread.id, ...identity }),
      },
    ];
  });
}

export function nonThreadNotices(
  environmentId: EnvironmentId,
  needs: ReadonlyArray<DirectorNeed>,
  approvals: ReadonlyArray<AgentApproval>,
  inbox: InboxState,
): MobileNotice[] {
  const rows = [
    ...needs.map((need) => ({
      key: `director:${need.key}`,
      source: "director" as const,
      label: titleCaseLabel(need.label),
      title: need.text,
      excerpt: null as string | null,
      at: need.at,
      signature: need.signature,
    })),
    ...approvals.map((approval) => ({
      key: `approval:${approval._tag}:${approval.id}`,
      source: "approval" as const,
      label:
        approval._tag === "spend"
          ? "Spending Approval"
          : approval._tag === "secret_use"
            ? "Saved Login Approval"
            : "Sign-In Required",
      title:
        approval._tag === "spend"
          ? `${approval.agentLabel}: ${approval.amount} ${approval.currency} to ${approval.payee}`
          : approval._tag === "secret_use"
            ? `${approval.agentLabel}: ${approval.secretName}`
            : `${approval.agentLabel}: ${approval.host}`,
      excerpt: approval.latestAssistantPreview ?? approval.threadTitle ?? null,
      at: approval.createdAt,
      signature: approval.id,
      approvalTag: approval._tag,
      threadId: approval.threadId ?? null,
    })),
  ];
  return rows.map((row) => ({
    ...row,
    environmentId,
    eventSignature: row.signature,
    unread: !isBellEntryRead(inbox, { ...row, at: null }),
  }));
}

export function noticeReadOp(notice: MobileNotice, at: string): InboxOp {
  return {
    op: "put",
    list: "bellRead",
    key: notice.key,
    value: bellSignature(notice.signature),
    at,
  };
}

/** Read-all uses each server's newest time, then explicitly reads entries without a reliable time. */
export function noticeReadAllOps(
  notices: ReadonlyArray<MobileNotice>,
  nowMs: number,
): ReadonlyMap<EnvironmentId, ReadonlyArray<InboxOp>> {
  const byEnvironment = new Map<EnvironmentId, MobileNotice[]>();
  for (const notice of notices) {
    const rows = byEnvironment.get(notice.environmentId) ?? [];
    rows.push(notice);
    byEnvironment.set(notice.environmentId, rows);
  }
  return new Map(
    [...byEnvironment].map(([id, rows]) => {
      const at = new Date(
        rows.reduce((latest, row) => Math.max(latest, Date.parse(row.at) || 0), nowMs),
      ).toISOString();
      return [
        id,
        [
          { op: "readAll", at },
          ...rows.filter((row) => row.source !== "thread").map((row) => noticeReadOp(row, at)),
        ],
      ];
    }),
  );
}

/** Null starts a baseline; read-state changes alone never create banners. */
export function newNoticeEvents(
  previous: ReadonlyMap<string, string> | null,
  notices: ReadonlyArray<MobileNotice>,
) {
  return {
    next: new Map(notices.map((notice) => [noticeKey(notice), notice.eventSignature])),
    fresh:
      previous === null
        ? []
        : notices.filter((notice) => previous.get(noticeKey(notice)) !== notice.eventSignature),
  };
}

export function shouldBannerNotice(
  notice: MobileNotice,
  input: {
    readonly active: boolean;
    readonly pathname: string;
    readonly preferences: Preferences;
    readonly now: Date;
    readonly nativeThreadDelivery?: boolean;
  },
): boolean {
  if (!input.active || input.pathname === "/notifications" || !notice.unread) return false;
  const prefs = input.preferences;
  if (notice.source === "director")
    return prefs.notifyOnDirectorAsk !== false && !input.pathname.startsWith("/director");
  if (notice.source === "approval")
    return prefs.notifyOnApproval !== false && !input.pathname.startsWith("/tasks");
  const thread = notice.thread;
  const kind = notice.kind;
  if (!thread || !kind) return false;
  if (
    input.nativeThreadDelivery &&
    kind !== "waiting_for_approval" &&
    kind !== "waiting_for_input"
  ) {
    return false;
  }
  // Match server push: only approvals and questions break through putting a thread away.
  if (
    kind !== "waiting_for_approval" &&
    kind !== "waiting_for_input" &&
    (thread.settledOverride === "settled" ||
      (thread.snoozedUntil !== null && Date.parse(thread.snoozedUntil) > input.now.getTime()))
  )
    return false;
  if (
    threadMutedOnDevice(prefs.mutedThreads, {
      environmentId: thread.environmentId,
      threadId: thread.id,
    })
  )
    return false;
  const enabled =
    kind === "completed"
      ? prefs.notifyOnCompletion
      : kind === "waiting_for_input"
        ? prefs.notifyOnInput
        : kind === "waiting_for_approval"
          ? prefs.notifyOnApproval
          : prefs.notifyOnFailure;
  if (enabled === false) return false;
  const path = `/threads/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.id)}`;
  const start = prefs.notifyQuietHours ? parseClockMinutes(prefs.notifyQuietHours.start) : null;
  const end = prefs.notifyQuietHours ? parseClockMinutes(prefs.notifyQuietHours.end) : null;
  return decideThreadNotification({
    kind,
    viewingThread: input.pathname === path || input.pathname.startsWith(`${path}/`),
    isSubagent: thread.lineage.relationshipToParent === "subagent",
    runDurationSeconds: runDurationSeconds(
      thread.latestRun?.startedAt,
      thread.latestRun?.completedAt,
    ),
    minRunSeconds: prefs.notifyMinRunSeconds,
    quietHours: start === null || end === null ? null : { startMinute: start, endMinute: end },
    localMinuteOfDay: minuteOfDay(input.now),
  }).notify;
}

/** Keep all completions in the inbox. Only the first in a burst can take the banner. */
export function pickWorkspaceBanner(notices: readonly MobileNotice[], active: MobileNotice | null) {
  const urgent = notices.find((notice) => notice.kind !== "completed");
  if (urgent) return urgent;
  return active ? null : (notices[0] ?? null);
}
