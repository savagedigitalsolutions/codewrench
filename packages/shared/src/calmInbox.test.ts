import { describe, expect, it } from "vite-plus/test";

import * as DateTime from "effect/DateTime";
import type { AgentTaskItem, DirectorItem, DirectorItemId, ThreadId } from "@t3tools/contracts";
import {
  calmInbox,
  calmText,
  checkInFoldsInto,
  checkInOnlyRefersToItems,
  matchesDecisionFilter,
  otherDecisionHiddenKey,
  otherDecisionNotNowKey,
  directorNoticeTarget,
  decisionAge,
  isAccessQuestion,
  resolveInlineThreadContext,
  triageNeeds,
} from "./calmInbox.ts";
import { makeBoard, makeItem } from "./director2Fixtures.ts";

describe("resolveInlineThreadContext", () => {
  it("returns null when both threadTitle and latestAssistantPreview are absent or blank", () => {
    expect(resolveInlineThreadContext({})).toBeNull();
    expect(
      resolveInlineThreadContext({ threadTitle: null, latestAssistantPreview: null }),
    ).toBeNull();
    expect(
      resolveInlineThreadContext({ threadTitle: "   ", latestAssistantPreview: "\n\t" }),
    ).toBeNull();
  });

  it("returns trimmed threadTitle and latestAssistantPreview", () => {
    expect(
      resolveInlineThreadContext({
        threadTitle: "  Launch campaign  ",
        latestAssistantPreview: "  I drafted the rollout plan and need approval to spend $45. ",
      }),
    ).toEqual({
      threadTitle: "Launch campaign",
      latestAssistantPreview: "I drafted the rollout plan and need approval to spend $45.",
    });
  });

  it("drops a preview that duplicates the card summary while keeping the thread title", () => {
    expect(
      resolveInlineThreadContext({
        threadTitle: "Weekly Inbox Sweep",
        latestAssistantPreview: "Triaged 14 emails and flagged two invoices…",
        dedupeAgainst: "Triaged 14 emails and flagged two invoices for your review before Friday.",
      }),
    ).toEqual({
      threadTitle: "Weekly Inbox Sweep",
      latestAssistantPreview: null,
    });
  });

  it("filters diagnostic lines in calm mode", () => {
    expect(
      resolveInlineThreadContext({
        threadTitle: "Deploy fix",
        latestAssistantPreview: "rg -n token /etc/secrets",
        calm: true,
      }),
    ).toEqual({
      threadTitle: "Deploy fix",
      latestAssistantPreview: null,
    });
  });
});

describe("calmText", () => {
  it("drops lines that carry a host path, an environment value or a stack frame", () => {
    const fallback = "Fallback";
    expect(calmText("Key is at /run/secrets/portal.key", fallback)).toBe(fallback);
    expect(calmText("See ~agents/.ssh/config", fallback)).toBe(fallback);
    expect(calmText("Set `PORTAL_KEY=abc123` first", fallback)).toBe(fallback);
    expect(calmText("at async Promise.all (index 0)", fallback)).toBe(fallback);
    expect(calmText("git reset --hard origin/main", fallback)).toBe(fallback);
    expect(calmText("Update `org/models.json` in PR #431 and/or ask Owner", fallback)).toBe(
      "Update org/models.json in PR #431 and/or ask Owner",
    );
  });

  it("preserves inline code identifiers and relative repo paths while unwrapping backticks", () => {
    expect(
      calmText(
        "Update `org/models.json` in `example/claude-config` so `gemini-4-carbon` powers research.",
        "fallback",
      ),
    ).toBe("Update org/models.json in example/claude-config so gemini-4-carbon powers research.");
  });

  it("blocks host filesystem paths, stack traces, and CLI invocations while keeping prose lines after them", () => {
    expect(
      calmText(
        [
          "Error: ENOENT /home/developer/private.txt",
          "rg -n secret /etc/passwd",
          "We verified the staging reply and need your go-ahead.",
        ].join("\n"),
        "fallback",
      ),
    ).toBe("We verified the staging reply and need your go-ahead.");
  });
});

describe("triageNeeds stale stopped aging", () => {
  const NOW = Date.parse("2026-12-01T20:00:00Z");
  const makeTask = (overrides: Partial<AgentTaskItem>): AgentTaskItem =>
    ({
      key: "thread:1",
      section: "needs-you",
      source: "thread",
      title: "Task",
      agentId: "ops",
      ownerLabel: null,
      need: "failed",
      detail: "Timed out",
      startedAt: null,
      updatedAt: "2026-12-01T18:00:00Z",
      threadId: "1",
      ...overrides,
    }) as AgentTaskItem;

  it("moves non-runaway failed and uncertain items older than olderAfterDays into older", () => {
    const triaged = triageNeeds(
      [
        makeTask({ key: "thread:recent-fail", updatedAt: "2026-11-30T18:00:00Z" }),
        makeTask({ key: "thread:ancient-fail", updatedAt: "2026-11-10T18:00:00Z" }),
        makeTask({
          key: "thread:runaway",
          need: "uncertain",
          runaway: true,
          updatedAt: "2026-11-10T18:00:00Z",
        }),
      ],
      NOW,
      7,
    );
    expect(triaged.stopped.map((t) => t.key)).toEqual(["thread:recent-fail", "thread:runaway"]);
    expect(triaged.older.map((t) => t.key)).toEqual(["thread:ancient-fail"]);
  });
});

describe("calmInbox Decide list", () => {
  const NOW = Date.parse("2026-12-02T12:00:00.000Z");
  const msAgo = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - ms));
  const daysAgo = (days: number) => msAgo(days * 86_400_000);
  const question = (id: string, fields: Partial<DirectorItem> = {}) =>
    makeItem({
      id: id as DirectorItemId,
      state: "needs_owner",
      questionKind: "run_again",
      createdAt: daysAgo(1),
      updatedAt: daysAgo(1),
      ...fields,
    });
  const checkIn = (id: string, fields: Partial<AgentTaskItem> = {}): AgentTaskItem => ({
    key: `check-in:${id}`,
    section: "needs-you",
    source: "check-in",
    title: "Platform Engineering",
    agentId: "org:platform-engineering",
    ownerLabel: null,
    need: "check-in",
    detail: null,
    startedAt: null,
    updatedAt: daysAgo(1),
    threadId: null,
    checkInId: id,
    ...fields,
  });
  const renewal = question("item_5945912a-1111-2222-3333-444455556666", {
    title: "Renew the Claude 2 Sign-In",
    question:
      "Can you renew the Claude 2 sign-in in CodeWrench before December 5 at 18:01 UTC so scheduled runs can keep using that account?",
    questionKind: "confirm_done",
  });
  const runners = question("item_60cadf97-1111-2222-3333-444455556666", {
    title: "Self-Hosted Runners",
    question: "Can you provision and register self-hosted macOS and Windows runners?",
  });
  const inbox = (
    items: DirectorItem[],
    tasks: AgentTaskItem[],
    options: { fold?: boolean; notNow?: string[] } = {},
  ) =>
    calmInbox({
      board: makeBoard({ items }),
      nowMs: NOW,
      notNow: (options.notNow ?? []).map((key) => ({ key, at: msAgo(60_000) })),
      aside: new Set(),
      approvals: [],
      tasks,
      voice: [],
      foldCheckIns: options.fold ?? true,
    });
  // The server sends `detail` as the first sentence and the whole ask as `askText`.
  const pointing = (id: string, ask: string, refs: string[], fields: Partial<AgentTaskItem> = {}) =>
    checkIn(id, {
      detail: ask.split(/(?<=[.!?])\s+/u)[0] ?? ask,
      itemRefs: refs,
      ...(refs.length === 1 ? { askText: ask } : {}),
      ...fields,
    });

  it("folds an ask that only points at one waiting item into that item's card", () => {
    const pointer = pointing(
      "c-renew",
      "Please renew the Claude 2 sign-in in CodeWrench before December 5 at 18:01 UTC. Board item item_5945912a tracks the renewal.",
      ["item_5945912a"],
    );
    expect(checkInFoldsInto(pointer, renewal)).toBe(true);
    const { decisions } = inbox([renewal], [pointer]);
    expect(decisions.map((decision) => decision.key)).toEqual([renewal.id]);
    expect(decisions[0]).toMatchObject({ kind: "question", checkIns: [pointer] });
  });

  it("never folds for a client that does not show the check-in on the item", () => {
    const pointer = pointing(
      "c-renew",
      "Please renew the Claude 2 sign-in in CodeWrench before December 5 at 18:01 UTC.",
      ["item_5945912a"],
    );
    const keys = inbox([renewal], [pointer], { fold: false }).decisions.map((d) => d.key);
    expect(keys).toEqual(expect.arrayContaining([renewal.id, "task:check-in:c-renew"]));
  });

  it("keeps an ask that names two items as its own card", () => {
    const both = pointing(
      "c-two",
      "Two questions wait: the runners (item_60cadf97) and the renewal (item_5945912a).",
      ["item_60cadf97", "item_5945912a"],
    );
    expect(checkInFoldsInto(both, renewal)).toBe(false);
    const keys = inbox([renewal, runners], [both]).decisions.map((decision) => decision.key);
    expect(keys).toContain("task:check-in:c-two");
  });

  it("keeps an ask that also wants something the item does not cover, or was not sent whole", () => {
    // The card's one-sentence detail would pass on its own; the second sentence keeps it a card.
    const more = pointing(
      "c-more",
      "Board item item_5945912a tracks the Claude 2 renewal. Six schedules also need switching back on.",
      ["item_5945912a"],
    );
    expect(checkInFoldsInto(more, renewal)).toBe(false);
    expect(inbox([renewal], [more]).decisions.map((d) => d.key)).toContain("task:check-in:c-more");
    // Naming the item does not excuse a sentence that asks for something else.
    const extra = pointing(
      "c-extra",
      "For item_5945912a, also send me the Stripe login and confirm the $500 spend.",
      ["item_5945912a"],
    );
    expect(checkInFoldsInto(extra, renewal)).toBe(false);
    // Too long to send whole: the server leaves out `askText`, so it never folds.
    const cut = checkIn("c-cut", {
      detail: "Please renew the Claude 2 sign-in (item_5945912a) before…",
      itemRefs: ["item_5945912a"],
    });
    expect(checkInFoldsInto(cut, renewal)).toBe(false);
    // Pointing at an item that is not waiting on you is not a fold either.
    expect(inbox([], [cut]).decisions.map((decision) => decision.key)).toEqual([
      "task:check-in:c-cut",
    ]);
  });

  it("hands a folded card's earlier asks to the next one, still pending", () => {
    const pointer = pointing(
      "c-renew",
      "Board item item_5945912a tracks the Claude 2 sign-in renewal.",
      ["item_5945912a"],
      {
        earlierAsks: [
          {
            checkInId: "c-schedules",
            detail: "Six schedules need switching back on.",
            createdAt: daysAgo(5),
          },
          { checkInId: "c-older", detail: "Rotate the deploy key.", createdAt: daysAgo(6) },
          { checkInId: "c-oldest", detail: "Renew the domain.", createdAt: daysAgo(7) },
        ],
        earlierAsksTotal: 14,
      },
    );
    const task = inbox([renewal], [pointer]).decisions.find((decision) => decision.kind === "task");
    expect(task).toMatchObject({
      key: "task:check-in:c-schedules",
      task: {
        checkInId: "c-schedules",
        detail: "Six schedules need switching back on.",
        earlierAsks: [{ checkInId: "c-older" }, { checkInId: "c-oldest" }],
        earlierAsksTotal: 13,
      },
    });
    expect(task?.kind === "task" && task.task.itemRefs).toBe(undefined);
    expect(task?.kind === "task" && task.task.askText).toBe(undefined);
    // Not Now on that promoted card holds: the next earlier ask takes the card instead.
    const putOff = inbox([renewal], [pointer], {
      notNow: ["check-in:c-schedules|c-schedules"],
    }).decisions.find((decision) => decision.kind === "task");
    expect(putOff).toMatchObject({
      key: "task:check-in:c-older",
      task: { earlierAsks: [{ checkInId: "c-oldest" }], earlierAsksTotal: 12 },
    });
  });

  it("ages questions from the first ask and keeps the filing date for older records", () => {
    const recent = question("recent", {
      createdAt: daysAgo(9),
      questionFirstAskedAt: daysAgo(1),
      questionTimesAsked: 2,
      updatedAt: daysAgo(0.1),
    });
    const older = question("older", { createdAt: daysAgo(2), questionFirstAskedAt: null });
    const { decisions } = inbox([recent, older], []);
    expect(decisions).toMatchObject([
      { key: "older", at: daysAgo(2), stale: false },
      { key: "recent", at: daysAgo(1), stale: false },
    ]);
  });

  it("groups decisions, most pressing first, then fresh before stale", () => {
    const staleQuestion = question("item_old", {
      title: "Old Question",
      question: "Which venue address should the crew use?",
      priority: "low",
      createdAt: daysAgo(9),
      // A later touch by the Director does not make it look new.
      updatedAt: daysAgo(0.1),
    });
    const freshQuestion = question("item_new", {
      title: "New Question",
      question: "Which lens kit should the second shooter bring?",
      priority: "low",
      createdAt: daysAgo(2),
    });
    const urgentStale = question("item_urgent", {
      title: "Urgent Question",
      question: "Which card should the deposit go on?",
      priority: "urgent",
      createdAt: daysAgo(8),
    });
    const approval = question("item_merge", {
      question: "PR #3324 changes the portal footer. Approve merging it that way?",
    });
    const client = question("item_client", {
      question:
        "Terence Fernandes re-inquired for Dec 19. Should we quote Dec 19, or kindly decline?",
    });
    const result = inbox(
      [staleQuestion, freshQuestion, urgentStale, approval, client, renewal],
      [],
    );
    expect(result.groups.map((group) => [group.label, group.decisions.map((d) => d.key)])).toEqual([
      ["Client Replies", ["item_client"]],
      ["Approvals", ["item_merge"]],
      ["Questions", ["item_urgent", "item_new", "item_old"]],
      ["Access and Sign-Ins", [renewal.id]],
    ]);
    expect(result.decisions.find((d) => d.key === "item_urgent")?.stale).toBe(true);
    expect(result.decisions.find((d) => d.key === "item_old")?.stale).toBe(true);
    expect(result.decisions.find((d) => d.key === "item_new")?.stale).toBe(false);
  });

  it("puts a sign-in check-in under Access and failed runs under Other", () => {
    const signIn = checkIn("c-sign", {
      detail: "Please sign in to the shared browser again.",
      access: {
        kind: "sign-in",
        requestId: "r1",
        service: "Vercel",
        url: null,
        amountUsd: null,
        reason: null,
      },
    });
    const stopped = makeItem({
      id: "item_stopped" as DirectorItemId,
      state: "failed",
      updatedAt: daysAgo(0.5),
      lastError: "boom",
    });
    const { groups } = inbox([stopped], [signIn]);
    expect(groups.find((group) => group.group === "access")?.decisions[0]?.key).toBe(
      "task:check-in:c-sign",
    );
    expect(groups.find((group) => group.group === "other")?.decisions).toMatchObject([
      { kind: "stopped", key: "item_stopped" },
    ]);
  });

  it("files only real sign-in questions under Access", () => {
    const access = (question: string) =>
      isAccessQuestion(makeItem({ state: "needs_owner", question }));
    expect(
      [
        "Should we reconnect with this couple in the spring?",
        "Reconnect with the planner after the holidays?",
        "The mini session expired from the booking page. Relist it?",
        "The promo token expired on Friday. Extend it?",
      ].map(access),
    ).toEqual([false, false, false, false]);
    expect(
      [
        "The Search Console session expired. Please reconnect Google.",
        "Claude 2 needs its credentials entered again (401 unauthorized).",
        "The login session expired. Can you sign back in?",
        "Please reconnect the account for the portal.",
      ].map(access),
    ).toEqual([true, true, true, true]);
  });

  it("reads ages like the Team Inbox card", () => {
    expect(decisionAge(msAgo(20_000), NOW)).toBe("Under 1m");
    expect(decisionAge(msAgo(45 * 60_000), NOW)).toBe("45m");
    expect(decisionAge(daysAgo(3), NOW)).toBe("3d");
    expect(decisionAge("", NOW)).toBeNull();
  });

  it("gives a pull request no age, since its scan time is not how long it waited", () => {
    const board = makeBoard({ items: [] });
    const { decisions } = calmInbox({
      board: {
        ...board,
        waitingOnYou: {
          scannedAt: daysAgo(9),
          pullRequests: [{ repo: "example/codewrench", number: 12, title: "Footer", url: "u" }],
          externalQuestions: [],
          deferred: [],
          caps: { perScan: 1, perDay: 1, open: 1 },
        },
      },
      nowMs: NOW,
      notNow: [],
      aside: new Set(),
      approvals: [],
      tasks: [],
      voice: [],
    });
    expect(decisions).toMatchObject([{ kind: "pr", stale: false }]);
    expect(decisionAge(decisions[0]!.at, NOW)).toBeNull();
  });

  it("maps bell notification keys to calmInbox decision keys", () => {
    expect(directorNoticeTarget("director:question:item_abc")).toBe("item_abc");
    expect(directorNoticeTarget("director:suggestion:item_def")).toBe("item_def");
    expect(directorNoticeTarget("director:stopped:item_ghi")).toBe("item_ghi");
    expect(directorNoticeTarget("director:externalInbox:q-9")).toBe("externalInbox:q-9");
    expect(directorNoticeTarget("director:pr:https://github.com/org/repo/pull/7")).toBe(
      "pr:https://github.com/org/repo/pull/7",
    );
    expect(directorNoticeTarget("director:voice:42")).toBe("voice:42");
    expect(directorNoticeTarget("approval:spend:sp-1")).toBe("approval:sp-1");
    expect(directorNoticeTarget("approval:secret_use:sec-1")).toBe("approval:sec-1");
    expect(directorNoticeTarget("approval:sign_in:si-1")).toBe("approval:si-1");
    expect(directorNoticeTarget("item_already_normalized")).toBe("item_already_normalized");
    expect(directorNoticeTarget("thread:abc")).toBeNull();
  });

  it("folds check-ins with status-pointer sentences and earlierAsks, but keeps extra asks", () => {
    const waiting = makeItem({
      id: "item_d9996419" as DirectorItemId,
      state: "needs_owner",
      title: "Renew Claude 2 sign-in",
      question: "Please renew Claude 2 sign-in before Dec 5.",
    });
    expect(
      checkInFoldsInto(
        {
          itemRefs: ["item_d9996419"],
          askText:
            "Renew Claude 2 sign-in on item_d9996419. This was already asked on Dec 2 and is unchanged.",
        },
        waiting,
      ),
    ).toBe(true);
    expect(
      checkInFoldsInto(
        {
          itemRefs: ["item_d9996419"],
          askText: "Renew Claude 2 sign-in on item_d9996419. Also approve the birthday quote?",
        },
        waiting,
      ),
    ).toBe(false);

    const task = pointing(
      "c-pointer",
      "Renew Claude 2 sign-in on item_d9996419. This was already asked on Dec 2 and is unchanged.",
      ["item_d9996419"],
      {
        earlierAsks: [
          {
            checkInId: "c-earlier",
            createdAt: daysAgo(1),
            detail: "Renew Claude 2 sign-in on item_d9996419.",
            itemRefs: ["item_d9996419"],
            askText: "Renew Claude 2 sign-in on item_d9996419.",
          },
        ],
      },
    );
    const { decisions } = inbox([waiting], [task]);
    expect(decisions.map((d) => d.key)).toEqual(["item_d9996419"]);
  });

  it("identifies check-ins that only refer to a set of done board items", () => {
    const done = new Set(["item_3b312261", "item_e8eb92bd"]);
    expect(
      checkInOnlyRefersToItems(
        "Waiting on item_3b312261 and item_e8eb92bd. This was already asked on Dec 2 and is unchanged.",
        done,
      ),
    ).toBe(true);
    expect(
      checkInOnlyRefersToItems(
        "Waiting on item_3b312261. Also please review the birthday slideshow quote.",
        done,
      ),
    ).toBe(false);
    expect(checkInOnlyRefersToItems("Waiting on item_3b312261 and item_still_open.", done)).toBe(
      false,
    );
  });

  const makeExternalQuestion = (overrides: Record<string, unknown> = {}) => ({
    id: "rq-1",
    lane: "externalInbox",
    question: "Need quote",
    clientName: "Alice",
    subject: null,
    clientMessage: null,
    proposedReply: null,
    channel: "portal",
    createdAt: msAgo(25 * 60_000),
    portalUrl: "https://portal.test/1",
    urgent: false,
    ageMinutes: 25,
    ...overrides,
  });

  it("classifies urgency and sorts urgent decisions ahead of routine ones", () => {
    const routine = makeItem({
      id: "item_routine" as DirectorItemId,
      state: "needs_owner",
      title: "Routine copy tweak",
      question: "Should we update the footer text?",
      updatedAt: daysAgo(1),
    });
    const outage = makeItem({
      id: "item_outage" as DirectorItemId,
      state: "needs_owner",
      title: "Production outage on checkout",
      question: "Site down — approve rollback?",
      updatedAt: msAgo(5 * 60_000),
    });
    const board = makeBoard({
      items: [routine, outage],
      waitingOnYou: {
        scannedAt: msAgo(1000),
        pullRequests: [
          { repo: "acme/app", number: 99, title: "Docs cleanup", url: "https://gh/99" },
        ],
        externalQuestions: [
          makeExternalQuestion({
            id: "rq-urgent",
            clientName: "Alice",
            question: "Invoice due today",
            urgent: true,
            ageMinutes: 25,
          }),
        ],
        deferred: [],
        caps: { perScan: 2, perDay: 4, open: 4 },
      },
    });
    const { decisions } = calmInbox({
      board,
      nowMs: NOW,
      notNow: [],
      aside: new Set(),
      approvals: [],
      tasks: [],
      voice: [],
    });
    expect(decisions.map((d) => [d.key, d.urgent, d.urgencyReason, d.urgencyLabel])).toEqual([
      ["externalInbox:rq-urgent", true, "client_waiting", "Client waiting"],
      ["item_outage", true, "outage", "Outage"],
      ["pr:https://gh/99", false, null, null],
      ["item_routine", false, null, null],
    ]);
  });

  it("filters decisions cleanly across all, urgent, approvals, prs, and questions", () => {
    const questionItem = makeItem({
      id: "item_q" as DirectorItemId,
      state: "needs_owner",
      title: "Routine question",
      question: "Pick A or B?",
    });
    const board = makeBoard({
      items: [questionItem],
      waitingOnYou: {
        scannedAt: msAgo(1000),
        pullRequests: [{ repo: "acme/app", number: 7, title: "Fix header", url: "https://gh/7" }],
        externalQuestions: [
          makeExternalQuestion({
            id: "rq-1",
            clientName: "Bob",
            question: "Need quote",
            urgent: true,
          }),
        ],
        deferred: [],
        caps: { perScan: 2, perDay: 4, open: 4 },
      },
    });
    const { decisions } = calmInbox({
      board,
      nowMs: NOW,
      notNow: [],
      aside: new Set(),
      approvals: [
        {
          _tag: "spend",
          id: "sp-1",
          agentId: "a1",
          agentLabel: "Alex",
          threadId: "thread-spend-1" as ThreadId,
          amount: "42",
          currency: "USD",
          payee: "Stripe",
          purpose: "Renew domain",
          link: null,
          createdAt: msAgo(60_000),
          expiresAt: "2026-10-30T11:00:00.000Z",
        },
      ],
      tasks: [],
      voice: [],
    });
    expect(decisions.filter((d) => matchesDecisionFilter(d, "all")).length).toBe(4);
    expect(decisions.filter((d) => matchesDecisionFilter(d, "urgent")).map((d) => d.key)).toEqual([
      "externalInbox:rq-1",
      "approval:sp-1",
    ]);
    expect(
      decisions.filter((d) => matchesDecisionFilter(d, "approvals")).map((d) => d.key),
    ).toEqual(["approval:sp-1"]);
    expect(decisions.filter((d) => matchesDecisionFilter(d, "prs")).map((d) => d.key)).toEqual([
      "pr:https://gh/7",
    ]);
    expect(
      decisions.filter((d) => matchesDecisionFilter(d, "questions")).map((d) => d.key),
    ).toEqual(["externalInbox:rq-1", "item_q"]);
  });

  it("sorts an already-replied Team Inbox question below one still waiting", () => {
    const board = makeBoard({
      items: [],
      waitingOnYou: {
        scannedAt: msAgo(1000),
        pullRequests: [],
        externalQuestions: [
          makeExternalQuestion({
            id: "rq-replied",
            createdAt: msAgo(90 * 60_000),
            repliedSinceAsked: { at: msAgo(60 * 60_000), by: "Team Inbox" },
          }),
          makeExternalQuestion({ id: "rq-waiting", createdAt: msAgo(5 * 60_000) }),
        ],
        deferred: [],
        caps: { perScan: 2, perDay: 4, open: 4 },
      },
    });
    const { decisions } = calmInbox({
      board,
      nowMs: NOW,
      notNow: [],
      aside: new Set(),
      approvals: [],
      tasks: [],
      voice: [],
    });
    expect(decisions.map((d) => d.key)).toEqual([
      "externalInbox:rq-waiting",
      "externalInbox:rq-replied",
    ]);
  });

  it("keeps a Team Inbox question in place when its reply predates the question", () => {
    const board = makeBoard({
      items: [],
      waitingOnYou: {
        scannedAt: msAgo(1000),
        pullRequests: [],
        externalQuestions: [
          makeExternalQuestion({
            id: "rq-asked-again",
            urgent: true,
            createdAt: msAgo(30 * 60_000),
            // Answered an earlier question on the conversation, not this one.
            repliedSinceAsked: { at: msAgo(24 * 60 * 60_000), by: "Team Inbox" },
          }),
          makeExternalQuestion({ id: "rq-waiting", createdAt: msAgo(5 * 60_000) }),
        ],
        deferred: [],
        caps: { perScan: 2, perDay: 4, open: 4 },
      },
    });
    const { decisions } = calmInbox({
      board,
      nowMs: NOW,
      notNow: [],
      aside: new Set(),
      approvals: [],
      tasks: [],
      voice: [],
    });
    expect(decisions.map((d) => d.key)).toEqual([
      "externalInbox:rq-asked-again",
      "externalInbox:rq-waiting",
    ]);
  });

  it("moves snoozed PR and Team Inbox decisions into laterOther and restores them after 3 days", () => {
    const pr = { repo: "acme/app", number: 5, title: "Refactor CSS", url: "https://gh/5" };
    const externalInbox = makeExternalQuestion({
      id: "rq-2",
      clientName: "Cara",
      question: "Confirm date",
      urgent: false,
    });
    const board = makeBoard({
      items: [],
      waitingOnYou: {
        scannedAt: msAgo(1000),
        pullRequests: [pr],
        externalQuestions: [externalInbox],
        deferred: [],
        caps: { perScan: 2, perDay: 4, open: 4 },
      },
    });
    const prKey = otherDecisionNotNowKey({ kind: "pr", pr });
    const externalKey = otherDecisionNotNowKey({ kind: "externalInbox", question: externalInbox });
    const notNow = [
      { key: prKey, at: daysAgo(1) },
      { key: externalKey, at: daysAgo(4) },
    ];
    expect(otherDecisionHiddenKey({ kind: "pr", pr }, notNow, NOW)).toBe(prKey);
    expect(
      otherDecisionHiddenKey({ kind: "externalInbox", question: externalInbox }, notNow, NOW),
    ).toBeNull();
    const res = calmInbox({
      board,
      nowMs: NOW,
      notNow,
      aside: new Set(),
      approvals: [],
      tasks: [],
      voice: [],
    });
    expect(res.decisions.map((d) => d.key)).toEqual(["externalInbox:rq-2"]);
    expect(res.laterOther).toMatchObject([
      { key: "pr:https://gh/5", notNowKey: prKey, closed: false },
    ]);
  });
});
