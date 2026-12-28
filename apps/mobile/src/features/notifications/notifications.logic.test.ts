import * as DateTime from "effect/DateTime";
import {
  DEFAULT_INBOX_STATE,
  EnvironmentId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type AgentApproval,
} from "@t3tools/contracts";
import { applyInboxOps, isBellEntryRead } from "@t3tools/shared/inboxState";
import type { DirectorNeed } from "@t3tools/shared/director2Board";
import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { makeThreadShellFixture } from "../../test-fixtures";
import {
  newNoticeEvents,
  pickWorkspaceBanner,
  nonThreadNotices,
  noticeKey,
  noticeReadAllOps,
  noticeReadOp,
  resolveNoticeNavigation,
  shouldBannerNotice,
  threadNotices,
} from "./notifications.logic";
import { handlesForegroundThread, registerForegroundNotifications } from "./foregroundDelivery";

const makeThread = (overrides: Partial<EnvironmentThreadShell> = {}) =>
  makeThreadShellFixture({ id: ThreadId.make("thread"), title: "Thread", ...overrides });

const now = new Date("2026-11-22T12:00:00.000Z");
const environmentId = EnvironmentId.make("one");
const secondId = EnvironmentId.make("two");
const finished = makeThread({
  environmentId,
  id: ThreadId.make("same-id"),
  runtime: null,
  latestRun: {
    runId: RunId.make("run"),
    status: "completed",
    requestedAt: "2026-11-22T11:00:00.000Z",
    startedAt: "2026-11-22T11:00:00.000Z",
    completedAt: "2026-11-22T11:10:00.000Z",
    assistantMessageId: null,
  },
});
const need: DirectorNeed = {
  key: "question:one",
  kind: "question",
  label: "Director asks",
  text: "May I continue?",
  at: now.toISOString(),
  signature: "question-v1",
};
const bannerInput = { active: true, pathname: "/", preferences: {}, now };

describe("mobile notifications", () => {
  it("lists completion, input, approval and failures, excluding workers, subagents and archived threads", () => {
    const rows = threadNotices(
      [
        finished,
        makeThread({ hasPendingApprovals: true }),
        makeThread({ hasPendingUserInput: true }),
        ...([null, "usage_limit"] as const).map((lastErrorClass) =>
          makeThread({
            runtime: {
              status: "failed",
              activeRunId: null,
              providerInstanceId: finished.providerInstanceId,
              providerName: "Codex",
              lastError: "Provider stopped",
              lastErrorClass,
              updatedAt: now.toISOString(),
            },
          }),
        ),
        { ...finished, archivedAt: now.toISOString() },
        { ...finished, id: ThreadId.make("director-worker:project:work") },
        { ...finished, lineage: { ...finished.lineage, relationshipToParent: "subagent" } },
        makeThread(),
      ],
      DEFAULT_INBOX_STATE,
    );
    expect(rows.map((row) => row.kind)).toEqual([
      "completed",
      "waiting_for_approval",
      "waiting_for_input",
      "failed",
      "limited",
    ]);
    expect(rows.every((row) => row.unread)).toBe(true);
  });

  it("uses the web bell signature and preserves environment isolation", () => {
    const first = threadNotices([finished], DEFAULT_INBOX_STATE)[0]!;
    const second = threadNotices(
      [{ ...finished, environmentId: secondId }],
      DEFAULT_INBOX_STATE,
    )[0]!;
    expect(first.signature).toBe("run:ready:2026-11-22T11:10:00.000Z");
    expect(noticeKey(first)).not.toBe(noticeKey(second));
    const read = applyInboxOps(
      DEFAULT_INBOX_STATE,
      [noticeReadOp(first, now.toISOString())],
      now.getTime(),
    );
    expect(threadNotices([finished], read)[0]?.unread).toBe(false);
    expect(
      threadNotices([{ ...finished, environmentId: secondId }], DEFAULT_INBOX_STATE)[0]?.unread,
    ).toBe(true);
    expect(
      threadNotices(
        [{ ...finished, latestRun: { ...finished.latestRun!, runId: RunId.make("next-run") } }],
        read,
      )[0]?.unread,
    ).toBe(true);
  });

  it.each(["approval", "input"] as const)(
    "makes request B unread and banners after reading %s A in the same run",
    (status) => {
      const request = (id: string, at: string) =>
        makeThread({
          ...finished,
          hasPendingApprovals: status === "approval",
          hasPendingUserInput: status === "input",
          source: {
            ...finished.source,
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make(id),
              kind: status === "approval" ? "command" : "user_input",
              createdAt: DateTime.makeUnsafe(at),
            },
          },
        });
      const a = request("request-A", "2026-11-22T11:20:00.000Z");
      const b = request("request-B", "2026-11-22T11:40:00.000Z");
      const first = threadNotices([a], DEFAULT_INBOX_STATE)[0]!;
      const readAt = "2026-11-22T11:30:00.000Z";
      for (const op of [noticeReadOp(first, readAt), { op: "readAll" as const, at: readAt }]) {
        const read = applyInboxOps(DEFAULT_INBOX_STATE, [op], now.getTime());
        expect(threadNotices([a], read)[0]?.unread).toBe(false);
        const next = threadNotices([b], read);
        expect(next[0]?.unread).toBe(true);
        expect(next[0]?.signature).toContain("request-B");
        const fresh = newNoticeEvents(newNoticeEvents(null, [first]).next, next).fresh;
        expect(fresh).toHaveLength(1);
        expect(shouldBannerNotice(fresh[0]!, bannerInput)).toBe(true);
        expect(shouldBannerNotice(fresh[0]!, { ...bannerInput, nativeThreadDelivery: true })).toBe(
          true,
        );
      }
    },
  );

  it.each(["completed", "failed", "limited", "waiting_for_approval", "waiting_for_input"] as const)(
    "honors snooze and settlement for %s, with approval/input exceptions",
    (kind) => {
      const base = threadNotices([finished], DEFAULT_INBOX_STATE)[0]!;
      const actionable = kind === "waiting_for_approval" || kind === "waiting_for_input";
      for (const fields of [
        { settledOverride: "settled" as const },
        { snoozedUntil: "2026-11-22T13:00:00.000Z" },
      ]) {
        expect(
          shouldBannerNotice({ ...base, kind, thread: { ...finished, ...fields } }, bannerInput),
        ).toBe(actionable);
      }
      expect(
        shouldBannerNotice(
          { ...base, kind, thread: { ...finished, snoozedUntil: now.toISOString() } },
          bannerInput,
        ),
      ).toBe(true);
    },
  );

  it("lets native FCM own terminal banners without swallowing Director or agent approval banners", () => {
    const input = { ...bannerInput, nativeThreadDelivery: true };
    const thread = threadNotices([finished], DEFAULT_INBOX_STATE)[0]!;
    expect(shouldBannerNotice(thread, input)).toBe(false);
    expect(shouldBannerNotice(thread, { ...input, nativeThreadDelivery: false })).toBe(true);
    const director = nonThreadNotices(environmentId, [need], [], DEFAULT_INBOX_STATE)[0]!;
    expect(shouldBannerNotice(director, input)).toBe(true);
    expect(shouldBannerNotice({ ...director, source: "approval" }, input)).toBe(true);
  });

  it("marks all environments read despite clock skew, including Director entries with no dependable timestamp", () => {
    const future = threadNotices(
      [
        {
          ...finished,
          latestRun: { ...finished.latestRun!, completedAt: "2026-11-23T12:00:00.000Z" },
        },
      ],
      DEFAULT_INBOX_STATE,
    )[0]!;
    const director = nonThreadNotices(secondId, [need], [], DEFAULT_INBOX_STATE)[0]!;
    const operations = noticeReadAllOps([future, director], now.getTime());
    expect(operations.size).toBe(2);
    const first = applyInboxOps(DEFAULT_INBOX_STATE, operations.get(environmentId)!, now.getTime());
    const second = applyInboxOps(DEFAULT_INBOX_STATE, operations.get(secondId)!, now.getTime());
    expect(isBellEntryRead(first, future)).toBe(true);
    expect(isBellEntryRead(second, { ...director, at: null })).toBe(true);
    expect(
      nonThreadNotices(secondId, [{ ...need, signature: "new-question" }], [], second)[0]?.unread,
    ).toBe(true);
  });

  it("lists all three agent approval kinds alongside Director needs", () => {
    const approvals = [
      {
        _tag: "spend",
        id: "spend-1",
        agentLabel: "Research",
        amount: 5,
        currency: "USD",
        payee: "Service",
        createdAt: now.toISOString(),
      },
      {
        _tag: "secret_use",
        id: "secret-1",
        agentLabel: "Research",
        secretName: "Work Login",
        createdAt: now.toISOString(),
      },
      {
        _tag: "sign_in",
        id: "sign-1",
        agentLabel: "Research",
        host: "example.com",
        createdAt: now.toISOString(),
      },
    ] as unknown as ReadonlyArray<AgentApproval>;
    const rows = nonThreadNotices(environmentId, [need], approvals, DEFAULT_INBOX_STATE);
    expect(rows.map((row) => row.label)).toEqual([
      "Director Asks",
      "Spending Approval",
      "Saved Login Approval",
      "Sign-In Required",
    ]);
    expect(rows.map((row) => row.key)).toEqual([
      "director:question:one",
      "approval:spend:spend-1",
      "approval:secret_use:secret-1",
      "approval:sign_in:sign-1",
    ]);
  });

  it("does not replay initial snapshots, reconnects or read-state changes", () => {
    const rows = threadNotices([finished], DEFAULT_INBOX_STATE);
    const initial = newNoticeEvents(null, rows);
    expect(initial.fresh).toEqual([]);
    expect(
      newNoticeEvents(
        initial.next,
        rows.map((row) => ({ ...row, unread: false })),
      ).fresh,
    ).toEqual([]);
    const changed = rows.map((row) => ({ ...row, eventSignature: "new-request" }));
    expect(newNoticeEvents(initial.next, changed).fresh).toHaveLength(1);
    expect(newNoticeEvents(null, changed).fresh).toEqual([]);
    expect(
      newNoticeEvents(initial.next, [...rows, { ...rows[0]!, environmentId: secondId }]).fresh,
    ).toHaveLength(1);
  });

  it("suppresses foreground banners for the viewed thread, background app, read entries and the notifications screen", () => {
    const notice = threadNotices([finished], DEFAULT_INBOX_STATE)[0]!;
    expect(shouldBannerNotice(notice, bannerInput)).toBe(true);
    expect(shouldBannerNotice(notice, { ...bannerInput, active: false })).toBe(false);
    expect(
      shouldBannerNotice(notice, { ...bannerInput, pathname: "/threads/one/same-id/files" }),
    ).toBe(false);
    expect(shouldBannerNotice(notice, { ...bannerInput, pathname: "/threads/two/same-id" })).toBe(
      true,
    );
    expect(shouldBannerNotice(notice, { ...bannerInput, pathname: "/notifications" })).toBe(false);
    expect(shouldBannerNotice({ ...notice, unread: false }, bannerInput)).toBe(false);
  });

  it("respects event toggles, scoped mutes, duration and quiet hours", () => {
    const notice = threadNotices([finished], DEFAULT_INBOX_STATE)[0]!;
    expect(
      shouldBannerNotice(notice, { ...bannerInput, preferences: { notifyOnCompletion: false } }),
    ).toBe(false);
    expect(
      shouldBannerNotice(notice, {
        ...bannerInput,
        preferences: { mutedThreads: [{ environmentId, threadId: finished.id }] },
      }),
    ).toBe(false);
    expect(
      shouldBannerNotice(notice, {
        ...bannerInput,
        preferences: { mutedThreads: [{ environmentId: secondId, threadId: finished.id }] },
      }),
    ).toBe(true);
    const quietNow = new Date(2026, 10, 22, 23, 0);
    expect(
      shouldBannerNotice(notice, {
        ...bannerInput,
        now: quietNow,
        preferences: { notifyQuietHours: { start: "22:00", end: "07:00" } },
      }),
    ).toBe(false);
    const short = threadNotices(
      [
        {
          ...finished,
          latestRun: { ...finished.latestRun!, completedAt: "2026-11-22T11:00:01.000Z" },
        },
      ],
      DEFAULT_INBOX_STATE,
    )[0]!;
    expect(shouldBannerNotice(short, bannerInput)).toBe(false);
    const approval = threadNotices(
      [makeThread({ hasPendingApprovals: true })],
      DEFAULT_INBOX_STATE,
    )[0]!;
    expect(
      shouldBannerNotice(approval, {
        ...bannerInput,
        now: quietNow,
        preferences: { notifyQuietHours: { start: "22:00", end: "07:00" } },
      }),
    ).toBe(true);
  });

  it("keeps OS foreground delivery for environments without live JS notifications", () => {
    const unregister = registerForegroundNotifications("one");
    expect(handlesForegroundThread("/threads/one/same-id", "completed")).toBe(true);
    expect(handlesForegroundThread("/threads/two/same-id", "completed")).toBe(false);
    expect(handlesForegroundThread("/threads/%ZZ/same-id", "completed")).toBe(false);
    unregister();
    expect(handlesForegroundThread("/threads/one/same-id", "completed")).toBe(false);
  });

  it("routes approval notices to Director when enabled and Tasks otherwise, and preserves approval metadata", () => {
    const approvals = [
      {
        _tag: "secret_use",
        id: "secret-1",
        agentLabel: "Publisher",
        secretName: "Deploy Key",
        threadId: ThreadId.make("thread-deploy"),
        threadTitle: "Release Build",
        latestAssistantPreview: "Ready to push tag v1.2.3.",
        createdAt: now.toISOString(),
      },
    ] as unknown as ReadonlyArray<AgentApproval>;
    const [directorNotice, approvalNotice] = nonThreadNotices(
      environmentId,
      [need],
      approvals,
      DEFAULT_INBOX_STATE,
    );
    expect(approvalNotice?.approvalTag).toBe("secret_use");
    expect(approvalNotice?.threadId).toBe(ThreadId.make("thread-deploy"));
    expect(approvalNotice?.excerpt).toBe("Ready to push tag v1.2.3.");

    const threadNotice = threadNotices([finished], DEFAULT_INBOX_STATE)[0]!;
    expect(resolveNoticeNavigation(threadNotice, { hasDirector: true })).toEqual({
      screen: "Thread",
      params: { environmentId, threadId: finished.id },
    });
    expect(resolveNoticeNavigation(directorNotice!, { hasDirector: true })).toEqual({
      screen: "Director",
      params: { environmentId, focusDecisionKey: "one" },
    });
    expect(resolveNoticeNavigation(approvalNotice!, { hasDirector: true })).toEqual({
      screen: "Director",
      params: { environmentId, focusDecisionKey: "approval:secret-1" },
    });
    expect(resolveNoticeNavigation(approvalNotice!, { hasDirector: false })).toEqual({
      screen: "Tasks",
      params: { environmentId },
    });
  });
});

it("keeps routine completions from replacing a pending question", () => {
  const completed = threadNotices([finished], DEFAULT_INBOX_STATE)[0]!;
  const question = { ...completed, kind: "waiting_for_input" as const };
  expect(pickWorkspaceBanner([completed, question], null)).toBe(question);
  expect(pickWorkspaceBanner([completed], question)).toBeNull();
  expect(pickWorkspaceBanner([completed], null)).toBe(completed);
});
