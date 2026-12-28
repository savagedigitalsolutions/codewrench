import { expect, it } from "vite-plus/test";
import {
  threadAttentionBucket,
  threadReviewTimestamp,
  threadAttentionUnread,
  sortThreadsByAttention,
  matchesThreadAttentionFilter,
  THREAD_FILTER_CHOICES,
  countThreadsByAttentionFilter,
  hiddenAsAutomation,
  countOwnThreadsWaiting,
  normalizeThreadAttentionFilter,
  isThreadActivelyShelvedAsSettled,
  isThreadMarkedSettled,
  isThreadShelvedAsSettled,
  type AttentionThread,
} from "./thread-attention.ts";
const old = "2026-10-20T10:00:00Z",
  recent = "2026-10-22T10:00:00Z",
  read = "2026-10-22T11:00:00Z";
const done: AttentionThread = {
  id: "done",
  latestRun: { status: "completed", completedAt: recent },
  lastVisitedAt: old,
};
it("puts input and unread results above running work and idle pins", () => {
  const idle = { id: "pin", pinnedAt: recent, createdAt: recent };
  const working = { id: "work", runtime: { status: "running", updatedAt: recent } };
  const input = { id: "input", hasPendingUserInput: true, createdAt: old };
  expect(sortThreadsByAttention([idle, working, done, input]).map((t) => t.id)).toEqual([
    "input",
    "done",
    "work",
    "pin",
  ]);
});
it("only explicit read watermarks clear results and errors; newer activity returns them", () => {
  expect(threadAttentionBucket(done)).toBe("ready-review");
  expect(threadAttentionBucket({ ...done, lastVisitedAt: read })).toBe("earlier");
  const failed = { ...done, runtime: { status: "failed", updatedAt: recent } };
  expect(threadAttentionBucket(failed)).toBe("needs-input");
  expect(threadAttentionBucket({ ...failed, lastVisitedAt: read })).toBe("earlier");
  expect(
    threadAttentionBucket({
      ...failed,
      lastVisitedAt: read,
      runtime: { status: "failed", updatedAt: "2026-10-22T12:00:00Z" },
      latestRun: { status: "failed", completedAt: "2026-10-22T12:00:00Z" },
    }),
  ).toBe("needs-input");
  expect(threadAttentionBucket({ ...done, lastVisitedAt: read, manualUnreadAt: read })).toBe(
    "ready-review",
  );
  expect(threadAttentionBucket({ ...done, lastVisitedAt: read, hasPendingApprovals: true })).toBe(
    "needs-input",
  );
});
it("keeps active background work working and handles a never-opened completion", () => {
  expect(threadAttentionBucket({ ...done, runtime: { status: "idle" } })).toBe("ready-review");
  expect(threadAttentionBucket({ ...done, lastVisitedAt: read, runtime: { status: "idle" } })).toBe(
    "earlier",
  );
  expect(threadAttentionBucket({ ...done, lastVisitedAt: null })).toBe("ready-review");
});
it("uses deterministic environment-scoped ties and ignores streaming updates", () => {
  const rows = ["b", "a"].map((environmentId) => ({
    id: "same",
    environmentId,
    createdAt: old,
    runtime: { status: "running", updatedAt: recent },
  }));
  expect(sortThreadsByAttention(rows).map((t) => t.environmentId)).toEqual(["a", "b"]);
  expect(
    sortThreadsByAttention([
      { ...rows[0]!, runtime: { status: "running", updatedAt: read } },
      rows[1]!,
    ]).map((t) => t.environmentId),
  ).toEqual(["a", "b"]);
});
it("keeps snoozed work out of All but exposes it explicitly and lets requests through", () => {
  const snoozed = { ...done, snoozedUntil: "2099-01-01T00:00:00Z" };
  expect(matchesThreadAttentionFilter(snoozed, "all", Date.parse(recent))).toBe(false);
  expect(matchesThreadAttentionFilter(snoozed, "snoozed", Date.parse(recent))).toBe(true);
  expect(
    matchesThreadAttentionFilter(
      { ...snoozed, hasPendingUserInput: true },
      "needs-input",
      Date.parse(recent),
    ),
  ).toBe(true);
  expect(
    matchesThreadAttentionFilter({ ...done, archivedAt: recent }, "all", Date.parse(recent)),
  ).toBe(false);
  expect(
    matchesThreadAttentionFilter(
      { ...done, settledOverride: "settled" },
      "done",
      Date.parse(recent),
    ),
  ).toBe(true);
});
it("reads legacy filter preferences compatibly", () => {
  expect(normalizeThreadAttentionFilter("awaiting-review")).toBe("ready-review");
  expect(normalizeThreadAttentionFilter("needs-me")).toBe("needs-input");
  expect(normalizeThreadAttentionFilter("invalid")).toBe("all");
});

it("expires snoozing at the supplied clock boundary", () => {
  const thread = { ...done, snoozedUntil: recent };
  const expiresAt = Date.parse(recent);
  expect(matchesThreadAttentionFilter(thread, "snoozed", expiresAt - 1)).toBe(true);
  expect(matchesThreadAttentionFilter(thread, "all", expiresAt - 1)).toBe(false);
  expect(matchesThreadAttentionFilter(thread, "snoozed", expiresAt)).toBe(false);
  expect(matchesThreadAttentionFilter(thread, "all", expiresAt)).toBe(true);
});

it("restores read state across reloads and resurfaces later completions", () => {
  const acknowledged = { ...done, lastVisitedAt: read };
  expect(threadAttentionBucket(JSON.parse(JSON.stringify(acknowledged)))).toBe("earlier");
  expect(
    threadAttentionBucket({ ...acknowledged, latestRun: { completedAt: "2026-10-22T12:00:00Z" } }),
  ).toBe("ready-review");
  expect(threadAttentionBucket({ ...acknowledged, pendingBackgroundTasks: [{ id: "task" }] })).toBe(
    "running",
  );
  expect(threadAttentionBucket({ ...acknowledged, hasQueuedMessages: true })).toBe("running");
  expect(threadAttentionBucket({ hasActionableProposedPlan: true, lastVisitedAt: null })).toBe(
    "ready-review",
  );
  expect(threadAttentionBucket({ ...acknowledged, hasPendingUserInput: true })).toBe("needs-input");
});

it("Working excludes archived, deleted, settled and idle sessions while retaining active work", () => {
  const working = { runtime: { status: "running" } };
  expect(matchesThreadAttentionFilter(working, "running", Date.parse(recent))).toBe(true);
  for (const lifecycle of [
    { archivedAt: recent },
    { deletedAt: recent },
    { settledOverride: "settled" },
  ]) {
    expect(
      matchesThreadAttentionFilter({ ...working, ...lifecycle }, "running", Date.parse(recent)),
    ).toBe(false);
  }
  expect(
    matchesThreadAttentionFilter({ runtime: { status: "idle" } }, "running", Date.parse(recent)),
  ).toBe(false);
  expect(
    matchesThreadAttentionFilter(
      { runtime: { status: "idle" }, hasQueuedMessages: true },
      "running",
      Date.parse(recent),
    ),
  ).toBe(true);
  expect(
    matchesThreadAttentionFilter(
      { runtime: { status: "idle" }, pendingBackgroundTasks: [{}] },
      "running",
      Date.parse(recent),
    ),
  ).toBe(true);
  expect(
    matchesThreadAttentionFilter(
      { ...working, settledOverride: "settled" },
      "done",
      Date.parse(recent),
    ),
  ).toBe(true);
});
it("keeps settled threads that need the user, or have a message queued, out of the Settled group", () => {
  const settled: AttentionThread = { ...done, lastVisitedAt: read, settledOverride: "settled" };
  expect(isThreadShelvedAsSettled(settled)).toBe(true);
  expect(isThreadShelvedAsSettled({ ...settled, settledOverride: null })).toBe(false);
  expect(isThreadShelvedAsSettled({ ...settled, settledOverride: "active" })).toBe(false);
  const needsUser: AttentionThread[] = [
    { ...settled, hasPendingApprovals: true },
    { ...settled, hasPendingUserInput: true },
    {
      ...settled,
      runtime: { status: "failed" },
      latestRun: { completedAt: "2026-10-22T12:00:00Z" },
    },
  ];
  for (const thread of needsUser) {
    expect(threadAttentionBucket(thread)).toBe("needs-input");
    expect(isThreadShelvedAsSettled(thread)).toBe(false);
  }
  // A failure the user has already opened no longer needs them.
  expect(
    isThreadShelvedAsSettled({ ...settled, runtime: { status: "failed", updatedAt: recent } }),
  ).toBe(true);
  // A proposed plan waiting for an answer in plan mode also stays in view, as mobile always kept it.
  expect(
    isThreadShelvedAsSettled({
      ...settled,
      interactionMode: "plan",
      hasActionableProposedPlan: true,
    }),
  ).toBe(false);
  // An old plan from an ordinary conversation is never implemented, so the server keeps it
  // "active" for good; it must not hold a thread the user settled out of the group.
  expect(
    isThreadShelvedAsSettled({
      ...settled,
      interactionMode: "default",
      hasActionableProposedPlan: true,
    }),
  ).toBe(true);
  expect(isThreadShelvedAsSettled({ ...settled, hasQueuedMessages: true })).toBe(false);
});

it("keeps an old failure old after refresh, viewing, and bookkeeping; a new run resurfaces it", () => {
  const failed = {
    id: "email-backlog",
    createdAt: old,
    latestRun: { status: "failed", completedAt: "2026-10-24T15:44:53Z" },
    runtime: { status: "failed", updatedAt: "2026-10-26T12:00:00Z" },
    updatedAt: "2026-10-26T12:00:00Z",
    unsettledAt: "2026-10-26T12:00:00Z",
    lastVisitedAt: old,
  };
  const newer = { ...failed, id: "newer", latestRun: { completedAt: "2026-10-25T12:00:00Z" } };
  expect(threadReviewTimestamp(failed)).toBe("2026-10-24T15:44:53Z");
  expect(threadAttentionBucket(failed)).toBe("needs-input");
  expect(threadAttentionUnread(failed)).toBe(true);
  expect(sortThreadsByAttention([failed, newer]).map((t) => t.id)).toEqual([
    "newer",
    "email-backlog",
  ]);
  const viewed = { ...failed, lastVisitedAt: "2026-10-26T10:00:00Z" };
  expect(threadReviewTimestamp(viewed)).toBe("2026-10-24T15:44:53Z");
  expect(threadAttentionBucket(viewed)).toBe("earlier");
  expect(threadAttentionUnread(viewed)).toBe(false);
  expect(threadAttentionBucket({ ...viewed, manualUnreadAt: viewed.lastVisitedAt })).toBe(
    "needs-input",
  );
  const newFailure = {
    ...viewed,
    latestRun: { status: "failed", completedAt: "2026-10-26T12:00:00Z" },
  };
  expect(threadReviewTimestamp(newFailure)).toBe("2026-10-26T12:00:00Z");
  expect(threadAttentionBucket(newFailure)).toBe("needs-input");
  expect(sortThreadsByAttention([newer, newFailure]).map((t) => t.id)).toEqual([
    "email-backlog",
    "newer",
  ]);
});

it("falls back through durable run/message history, never refresh or visited timestamps", () => {
  const thread = { runtime: { status: "failed", updatedAt: read }, lastVisitedAt: read };
  expect(threadReviewTimestamp(thread)).toBeUndefined();
  expect(threadReviewTimestamp({ ...thread, createdAt: old })).toBe(old);
  expect(threadReviewTimestamp({ ...thread, createdAt: old, latestUserMessageAt: recent })).toBe(
    recent,
  );
  expect(
    threadReviewTimestamp({
      ...thread,
      latestRun: { completedAt: "invalid", requestedAt: old },
      latestUserMessageAt: recent,
    }),
  ).toBe(old);
  expect(threadAttentionBucket({ ...thread, latestUserMessageAt: old })).toBe("earlier");
  expect(threadAttentionBucket({ ...thread, lastVisitedAt: null })).toBe("needs-input");
});

it("Failed lists threads whose latest run failed, until they are settled or archived", () => {
  const failed = { runtime: { status: "failed" }, lastVisitedAt: recent };
  const now = Date.parse(recent);
  expect(matchesThreadAttentionFilter(failed, "failed", now)).toBe(true);
  expect(
    matchesThreadAttentionFilter({ ...failed, settledOverride: "settled" }, "failed", now),
  ).toBe(false);
  expect(matchesThreadAttentionFilter({ ...failed, archivedAt: recent }, "failed", now)).toBe(
    false,
  );
  expect(matchesThreadAttentionFilter({ runtime: { status: "running" } }, "failed", now)).toBe(
    false,
  );
  expect(countThreadsByAttentionFilter([failed, done], now).failed).toBe(1);
});

it("counts only the user's own open threads with a question or approval", () => {
  const asks = { createdBy: "user", hasPendingUserInput: true };
  expect(
    countOwnThreadsWaiting([
      asks,
      { createdBy: "user", hasPendingApprovals: true },
      { createdBy: "user" },
      { createdBy: "agent", hasPendingUserInput: true },
      { hasPendingUserInput: true },
      { ...asks, archivedAt: recent },
      // A failed run is not a question.
      { createdBy: "user", runtime: { status: "failed" } },
    ]),
  ).toBe(2);
});

it("single-pass countThreadsByAttentionFilter matches matchesThreadAttentionFilter across all states", () => {
  const older = "2026-04-01T00:00:00.000Z";
  const now = Date.parse(recent);
  const matrix = [
    { id: "t-archived", archivedAt: recent, hasPendingApprovals: true },
    { id: "t-deleted", deletedAt: recent, hasPendingUserInput: true },
    { id: "t-snoozed", snoozedUntil: "2026-06-01T00:00:00.000Z" },
    { id: "t-snoozed-urgent", snoozedUntil: "2026-06-01T00:00:00.000Z", hasPendingApprovals: true },
    { id: "t-running", runtime: { status: "running" }, pinnedAt: recent },
    { id: "t-running-settled", runtime: { status: "running" }, settledOverride: "settled" },
    { id: "t-failed-unreviewed", runtime: { status: "failed" }, createdAt: recent },
    {
      id: "t-failed-reviewed",
      runtime: { status: "failed" },
      createdAt: older,
      lastVisitedAt: recent,
    },
    {
      id: "t-failed-settled",
      runtime: { status: "failed" },
      settledOverride: "settled",
      lastVisitedAt: recent,
    },
    { id: "t-unread", latestRun: { completedAt: recent }, lastVisitedAt: older },
    { id: "t-unread-never-visited", latestRun: { completedAt: recent } },
    { id: "t-queued", hasQueuedMessages: true },
    { id: "t-earlier", createdAt: older, lastVisitedAt: recent },
    { id: "t-auto", source: { origin: "scheduled" }, createdAt: older, lastVisitedAt: recent },
    { id: "t-done-pinned", settledOverride: "settled", pinnedAt: recent, lastVisitedAt: recent },
  ];
  const counts = countThreadsByAttentionFilter(matrix, now);
  for (const { value } of THREAD_FILTER_CHOICES) {
    const expected = matrix.filter((thread) =>
      matchesThreadAttentionFilter(thread, value, now),
    ).length;
    expect(counts[value], `filter=${value}`).toBe(expected);
  }
});

it("excludes hidden automation threads from non-automation chip counts while keeping urgent ones and the automation chip count", () => {
  const now = Date.parse(recent);
  const threads: AttentionThread[] = [
    { id: "mine", latestRun: { completedAt: recent }, lastVisitedAt: old },
    {
      id: "cron-quiet",
      source: { origin: "scheduled" },
      latestRun: { completedAt: recent },
      lastVisitedAt: old,
    },
    {
      id: "cron-running",
      source: { origin: "scheduled" },
      runtime: { status: "running" },
    },
    {
      id: "cron-snoozed",
      source: { origin: "scheduled" },
      snoozedUntil: "2026-12-01T00:00:00Z",
    },
    {
      id: "cron-asks",
      source: { origin: "scheduled" },
      hasPendingUserInput: true,
    },
  ];
  const hiddenCounts = countThreadsByAttentionFilter(threads, now, true);
  expect(hiddenCounts.automation).toBe(3);
  expect(hiddenCounts.all).toBe(2);
  expect(hiddenCounts.unread).toBe(1);
  expect(hiddenCounts.running).toBe(0);
  expect(hiddenCounts.snoozed).toBe(0);
  expect(hiddenCounts["needs-input"]).toBe(1);
  const shownCounts = countThreadsByAttentionFilter(threads, now, false);
  expect(shownCounts.all).toBe(4);
  expect(shownCounts.unread).toBe(2);
  expect(shownCounts.running).toBe(1);
  expect(shownCounts.snoozed).toBe(1);
  expect(shownCounts.automation).toBe(3);
});

it("treats agent-spawned top-level threads as automation while keeping subagents and system imports visible", () => {
  const now = Date.parse(recent);
  const agentThread = {
    id: "agent-launched",
    source: { createdBy: "agent", creationSource: "mcp" },
  };
  const agentAsking = {
    id: "agent-asking",
    source: { createdBy: "agent", creationSource: "mcp" },
    hasPendingUserInput: true,
  };
  const subagent = {
    id: "subagent-1",
    lineage: { relationshipToParent: "subagent" },
    source: { createdBy: "agent", creationSource: "mcp" },
  };
  const legacyImport = {
    id: "legacy-v1",
    source: { createdBy: "system", creationSource: "server" },
  };

  expect(hiddenAsAutomation(agentThread)).toBe(true);
  expect(hiddenAsAutomation(agentAsking)).toBe(false);
  expect(hiddenAsAutomation(subagent)).toBe(false);
  expect(hiddenAsAutomation(legacyImport)).toBe(false);

  expect(matchesThreadAttentionFilter(agentThread, "automation", now)).toBe(true);
  expect(matchesThreadAttentionFilter(agentAsking, "automation", now)).toBe(true);
  expect(matchesThreadAttentionFilter(subagent, "automation", now)).toBe(false);
  expect(matchesThreadAttentionFilter(legacyImport, "automation", now)).toBe(false);
  expect(
    countThreadsByAttentionFilter([agentThread, agentAsking, subagent, legacyImport], now)
      .automation,
  ).toBe(2);
});

it("treats auto-settled and v1-migrated settledAt threads identically to explicit settledOverride unless overridden to active", () => {
  const now = Date.parse(recent);
  const autoSettled: AttentionThread = {
    id: "auto-settled",
    settledAt: old,
    settledOverride: null,
    lastVisitedAt: read,
    latestRun: { status: "completed", completedAt: recent },
  };
  const explicitActive: AttentionThread = {
    ...autoSettled,
    id: "explicit-active",
    settledOverride: "active",
  };
  const waitingSettled: AttentionThread = {
    ...autoSettled,
    id: "waiting-settled",
    runtime: { status: "waiting", updatedAt: recent },
  };

  expect(isThreadMarkedSettled(autoSettled)).toBe(true);
  expect(isThreadShelvedAsSettled(autoSettled)).toBe(true);
  expect(isThreadActivelyShelvedAsSettled(autoSettled)).toBe(true);
  expect(matchesThreadAttentionFilter(autoSettled, "done", now)).toBe(true);
  expect(
    matchesThreadAttentionFilter(
      { ...autoSettled, runtime: { status: "failed", updatedAt: old } },
      "failed",
      now,
    ),
  ).toBe(false);

  expect(isThreadMarkedSettled(explicitActive)).toBe(false);
  expect(isThreadShelvedAsSettled(explicitActive)).toBe(false);
  expect(matchesThreadAttentionFilter(explicitActive, "done", now)).toBe(false);

  expect(isThreadActivelyShelvedAsSettled(waitingSettled)).toBe(false);
  expect(countThreadsByAttentionFilter([autoSettled, explicitActive], now).done).toBe(1);
});

it("aligns snooze filtering with pinned priority, post-snooze run completion wakes, and pre-existing snoozed failures", () => {
  const now = Date.parse("2026-10-22T12:00:00Z");
  const future = "2026-10-23T12:00:00Z";
  const snoozedPin: AttentionThread = {
    id: "snoozed-pin",
    pinnedAt: recent,
    snoozedAt: recent,
    snoozedUntil: future,
  };
  const wokenByCompletion: AttentionThread = {
    id: "woken-by-completion",
    snoozedAt: "2026-10-22T10:00:00Z",
    snoozedUntil: future,
    latestRun: { status: "completed", completedAt: "2026-10-22T11:00:00Z" },
  };
  const snoozedOldFailure: AttentionThread = {
    id: "snoozed-old-failure",
    snoozedAt: "2026-10-22T11:00:00Z",
    snoozedUntil: future,
    runtime: { status: "failed", updatedAt: "2026-10-22T10:00:00Z" },
    latestRun: { status: "failed", completedAt: "2026-10-22T10:00:00Z" },
  };
  const freshFailureAfterSnooze: AttentionThread = {
    ...snoozedOldFailure,
    id: "fresh-failure",
    runtime: { status: "failed", updatedAt: "2026-10-22T11:30:00Z" },
    latestRun: { status: "failed", completedAt: "2026-10-22T11:30:00Z" },
  };

  expect(matchesThreadAttentionFilter(snoozedPin, "all", now)).toBe(true);
  expect(matchesThreadAttentionFilter(snoozedPin, "snoozed", now)).toBe(false);

  expect(matchesThreadAttentionFilter(wokenByCompletion, "all", now)).toBe(true);
  expect(matchesThreadAttentionFilter(wokenByCompletion, "snoozed", now)).toBe(false);

  expect(matchesThreadAttentionFilter(snoozedOldFailure, "all", now)).toBe(false);
  expect(matchesThreadAttentionFilter(snoozedOldFailure, "snoozed", now)).toBe(true);

  expect(matchesThreadAttentionFilter(freshFailureAfterSnooze, "all", now)).toBe(true);
  expect(matchesThreadAttentionFilter(freshFailureAfterSnooze, "needs-input", now)).toBe(true);

  const counts = countThreadsByAttentionFilter(
    [snoozedPin, wokenByCompletion, snoozedOldFailure, freshFailureAfterSnooze],
    now,
  );
  expect(counts.all).toBe(3);
  expect(counts.snoozed).toBe(1);
  expect(counts.pinned).toBe(1);
});
