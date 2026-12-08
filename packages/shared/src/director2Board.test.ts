import {
  ProviderInstanceId,
  type DirectorEvent,
  type DirectorInitiativeId,
  type DirectorItemId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeBoard, makeInitiative, makeItem } from "./director2Fixtures.ts";
import {
  directorHandling,
  handlingLine,
  plainAsk,
  technicalDetail,
  activeLanes,
  companyBoard,
  itemRunStatus,
  answerChoices,
  batchChoices,
  batchKey,
  boardHoldLabel,
  needsByDepartment,
  budgetUsedPercent,
  cleanOutcomes,
  itemModelLine,
  directorCommandErrorText,
  DIRECTOR_NOT_NOW_MS,
  directorDigest,
  directorNeeds,
  directorClosedKey,
  directorNotNowKey,
  groupItemsByAgent,
  primaryAnswerKey,
  withoutClosed,
  evidenceChips,
  feedEntries,
  groupByInitiative,
  itemWaitingOn,
  itemsNeedingYou,
  outcomeChips,
  outcomeFromText,
  outcomeSuggestions,
  legacySuggestionsAside,
  splitDirectorNotNow,
  suggestionItems,
  suggestionKey,
  todayHeadline,
  voiceAsks,
  decisionShape,
} from "./director2Board.ts";

const itemId = (id: string) => id as DirectorItemId;
const initiativeId = (id: string) => id as DirectorInitiativeId;

describe("Calm Inbox", () => {
  it("keeps only handed-off items in handling, newest first, without changing the board", () => {
    const older = makeItem({
      handlingReason: "dependency_failed",
      lastError: "Dependency abc is missing.",
    });
    const newer = makeItem({
      handlingReason: "final_failure",
      attempts: 3,
      updatedAt: "2026-11-01T12:00:00Z",
      lastError: "grep: /tmp/draft: missing",
    });
    const choice = makeItem({
      state: "needs_owner",
      questionKind: "run_again",
      question: "This job reached its $5.00 limit. Allow more?",
    });
    const board = makeBoard({ items: [older, choice, newer, makeItem({ state: "failed" })] });
    expect(directorHandling(board)).toEqual([newer, older]);
    expect(itemsNeedingYou(board)).toEqual([choice]);
    expect(suggestionItems(board, new Set()).waiting).toEqual([]);
    expect(board.items[0]).toBe(older);
    expect(handlingLine(newer)).toBe("Failed 3 times. The Director is working out another way.");
    expect(handlingLine(older)).toContain("Earlier work did not finish.");
  });
  it("keeps questions readable and returns each diagnostic once", () => {
    const error = "grep: /tmp/draft: missing";
    const legacy = makeItem({
      question: `A draft failed. Last problem: ${error}. Run it again, or cancel it?`,
      lastError: error,
    });
    expect(plainAsk(legacy)).toBe("A draft failed. Run it again, or cancel it?");
    expect(technicalDetail(legacy)?.match(/grep:/g)).toHaveLength(1);
    for (const detail of [
      error,
      "TypeError: unavailable\n at run (/src/test.ts:1)",
      "/tmp/build.log:17: command failed",
      "at /home/runner/build.js:45:9",
      "Traceback (most recent call last)",
    ]) {
      const ask = makeItem({
        question: `Should the draft wait?\n${detail}`,
        lastError: "Worker stopped",
      });
      expect(plainAsk(ask)).toBe("Should the draft wait?");
      expect(technicalDetail(ask)).toContain(detail);
      expect(technicalDetail(ask)).toContain("Worker stopped");
    }
    const path = makeItem({ question: "Should we keep /tmp/draft.md for review?" });
    expect(plainAsk(path)).toBe("Should we keep the file for review?");
    expect(technicalDetail(path)).toBe("/tmp/draft.md");
    expect(plainAsk(makeItem({ question: "Shall we wait until Friday?" }))).toBe(
      "Shall we wait until Friday?",
    );
    expect(technicalDetail(makeItem())).toBeNull();
  });
});

describe("groupByInitiative", () => {
  const board = makeBoard({
    initiatives: [
      makeInitiative({ id: initiativeId("low"), title: "Tidy docs", priority: "low" }),
      makeInitiative({ id: initiativeId("ini-1"), priority: "high" }),
      makeInitiative({ id: initiativeId("gone"), status: "cancelled" }),
      makeInitiative({ id: initiativeId("empty"), title: "Plan Q1", priority: "normal" }),
    ],
    items: [
      makeItem({ id: itemId("a"), state: "done" }),
      makeItem({ id: itemId("b"), state: "needs_owner" }),
      makeItem({ id: itemId("c"), state: "running", laneAgentId: "agent-seo" }),
      makeItem({ id: itemId("d"), initiativeId: null }),
      makeItem({ id: itemId("e"), initiativeId: initiativeId("gone") }),
    ],
  });

  it("puts outcomes in priority order, open work first, and loose work last", () => {
    const groups = groupByInitiative(board, null);
    expect(groups.map((group) => group.initiative?.id ?? null)).toEqual([
      "ini-1",
      "empty",
      "low",
      null,
    ]);
    expect(groups[0]!.items.map((item) => item.id)).toEqual(["b", "c", "a"]);
    expect(groups[0]).toMatchObject({ open: 2, done: 1 });
    // Work under a cancelled outcome is not lost.
    expect(groups[3]!.items.map((item) => item.id)).toEqual(["d", "e"]);
  });

  it("shows only one agent's work, and only the outcomes it works on", () => {
    const groups = groupByInitiative(board, "agent-seo");
    expect(groups).toHaveLength(1);
    expect(groups[0]!.items.map((item) => item.id)).toEqual(["c"]);
  });
});

it("filters mixed-company outcomes by the assigned lane", () => {
  const a = makeItem({ id: itemId("a"), laneAgentId: "acme" });
  const b = makeItem({ id: itemId("b"), laneAgentId: "savage" });
  const board = makeBoard({ items: [a, b] });
  expect(companyBoard(board, null)).toBe(board);
  expect(companyBoard(board, new Set(["acme"]))?.items).toEqual([a]);
  expect(companyBoard(board, new Set())?.initiatives).toEqual([]);
});

it("shows elapsed minutes and current plus previously charged spend", () => {
  const item = makeItem({
    state: "running",
    startedAt: "2026-10-30T10:00:00Z",
    costUsd: 1,
    liveRun: { step: "Checking Types", costUsd: 0.25 },
  });
  expect(itemRunStatus(item, Date.parse("2026-10-30T10:12:30Z"))).toBe(
    "Checking Types · 12m · $1.25",
  );
});

describe("activeLanes", () => {
  it("lists running and checking work with an agent, longest running first", () => {
    const lanes = activeLanes(
      makeBoard({
        items: [
          makeItem({ id: itemId("late"), state: "running", startedAt: "2026-10-30T10:00:00Z" }),
          makeItem({ id: itemId("early"), state: "verifying", startedAt: "2026-10-30T08:00:00Z" }),
          makeItem({ id: itemId("nobody"), state: "running", laneAgentId: null }),
          makeItem({ id: itemId("queued"), state: "queued" }),
        ],
      }),
    );
    expect(lanes.map((lane) => lane.item.id)).toEqual(["early", "late"]);
  });
});

describe("evidenceChips", () => {
  it("names each check in plain words and marks it met once the item is done", () => {
    const chips = evidenceChips(
      makeItem({
        state: "done",
        acceptance: [
          { kind: "pr_merged", target: "https://github.com/o/r/pull/1" },
          { kind: "url", target: "https://example.com", expect: "Thanks" },
        ],
      }),
    );
    expect(chips.map((chip) => [chip.label, chip.met])).toEqual([
      ["PR merged", true],
      ["Page is live", true],
    ]);
    expect(chips[1]!.title).toBe('https://example.com shows "Thanks"');
  });
});

describe("answerChoices", () => {
  it("offers approve only where approving means something", () => {
    expect(answerChoices({ questionKind: "allow" }).map((c) => c.decision)).toEqual([
      "approve",
      "cancel",
    ]);
    expect(answerChoices({ questionKind: "run_again" }).map((c) => c.decision)).toEqual([
      "retry",
      "cancel",
    ]);
  });

  it("offers a worker's own choices, each sent back as the owner's answer", () => {
    const choices = answerChoices({
      questionKind: "run_again",
      questionChoices: ["Yes: send A", "No: send B"],
      sourceClearedAt: null,
    });
    expect(choices.map((c) => [c.decision, c.label, c.note])).toEqual([
      ["retry", "Yes: send A", "Yes: send A"],
      ["retry", "No: send B", "No: send B"],
      ["cancel", "Cancel", undefined],
    ]);
    expect(new Set(choices.map((c) => c.key)).size).toBe(choices.length);
  });

  it("lets a question whose problem went away close as handled", () => {
    expect(
      answerChoices({ questionKind: "run_again", sourceClearedAt: "2026-10-30T09:00:00.000Z" }).map(
        (c) => c.label,
      ),
    ).toEqual(["Already Handled", "Run It Again", "Cancel"]);
  });
});

describe("answer labels match what the item needs", () => {
  const ask = (question: string, extra: Partial<Parameters<typeof answerChoices>[0]> = {}) =>
    answerChoices({ questionKind: "run_again", question, ...extra });
  const labels = (question: string) => ask(question).map((c) => c.label);

  it("keeps Retry for a run that really failed", () => {
    const failed =
      "Fix the gallery upload failed 3 times. Last error: Ran past twice its expected 30 minutes. Run it again, or cancel it?";
    expect(decisionShape({ questionKind: "run_again", question: failed })).toBe("failed_run");
    expect(labels(failed)).toEqual(["Retry Failed Run", "Cancel"]);
    expect(ask(failed)[0]).toMatchObject({ decision: "retry" });
    expect(
      labels("Nightly sync is stuck: no progress for 2 hours. Run it again, or cancel it?"),
    ).toEqual(["Retry Failed Run", "Cancel"]);
    // Only the kernel's closing phrase marks a failed run; a worker mentioning a failure does not.
    expect(
      decisionShape({
        questionKind: "run_again",
        question: "The upload failed 3 times. Which folder should it use instead?",
      }),
    ).toBe("question");
  });

  it("gives a question an answer box with Answer and Continue, not Retry", () => {
    const question =
      "Can you provision and register self-hosted macOS and Windows runners for Acme Cloud?";
    expect(decisionShape({ questionKind: "run_again", question })).toBe("question");
    const choices = ask(question);
    expect(choices.map((c) => c.label)).toEqual(["Answer and Continue", "Cancel"]);
    expect(choices[0]).toMatchObject({ decision: "retry", needsNote: true });
    expect(
      labels(
        "Should we quote Dec 19 (and at standard hourly pricing or a specific amount), or kindly decline?",
      ),
    ).toEqual(["Answer and Continue", "Cancel"]);
  });

  it("gives a yes or no Approve, and a Decline that cancels and never re-queues", () => {
    const merge =
      "PR #3324 changes when Team Inbox writes a first reply. Approve merging it that way?";
    expect(decisionShape({ questionKind: "run_again", question: merge })).toBe("approval");
    expect(ask(merge).map((c) => [c.label, c.decision, c.note, c.hint])).toEqual([
      ["Approve", "retry", "Approved.", undefined],
      ["Decline", "cancel", undefined, "Cancels This Item"],
      ["Answer and Continue", "retry", undefined, undefined],
    ]);
    expect(labels("May the worker use disposable test credentials?")).toContain("Approve");
    // Nothing here approves a hard stop: no choice is an `approve` decision.
    expect(ask(merge).some((c) => c.decision === "approve")).toBe(false);
  });

  it("never lets Decline re-queue, whatever the yes or no", () => {
    for (const question of [
      "This job reached its $5.00 limit. Allow more?",
      "May the worker use disposable test credentials?",
      "OK to merge PR #12?",
    ]) {
      const decline = ask(question).find((c) => c.label === "Decline");
      expect(decline, question).toMatchObject({ decision: "cancel", hint: "Cancels This Item" });
    }
  });

  it("asks for words when the yes or no is not the whole ask", () => {
    for (const question of [
      "OK to settle the 600 never-run agent-conversation copies by archiving them? The other 10 questions for you, including PRs #2825, #2828 and #2829, are listed in review-summary.md.",
      "May the worker use X? If so, which account?",
      "Should it merge now, or should it wait?",
      "OK to publish. Which time works?",
    ]) {
      expect(decisionShape({ questionKind: "run_again", question }), question).toBe("question");
      expect(labels(question), question).not.toContain("Approve");
    }
  });

  it("leaves hard stops, done checks and a worker's own choices as they were", () => {
    expect(
      answerChoices({ questionKind: "allow", question: "Approve sending this?" }).map(
        (c) => c.label,
      ),
    ).toEqual(["Allow It", "Don't"]);
    expect(
      answerChoices({ questionKind: "confirm_done", question: "Can you renew it?" }).map(
        (c) => c.label,
      ),
    ).toEqual(["Looks Done", "Run It Again", "Cancel"]);
    expect(labels("Should this item run again?")).toEqual(["Run It Again", "Cancel"]);
    expect(ask("Approve it?", { questionChoices: ["Yes", "No"] }).map((c) => c.label)).toEqual([
      "Yes",
      "No",
      "Cancel",
    ]);
  });
});

describe("feedEntries", () => {
  const event = (sequence: number, kind: string, summary: string): DirectorEvent => ({
    sequence,
    at: "2026-10-30T09:00:00.000Z",
    kind,
    actor: "kernel",
    itemId: null,
    initiativeId: null,
    laneAgentId: null,
    summary,
    detail: null,
  });
  const names = new Map([
    ["agent-desk", "Client Delivery Desk"],
    ["agent-seo", "SEO"],
    ["agent-director", "Director"],
  ]);

  it("drops wakes, repeats and raw agent ids, newest first", () => {
    const entries = feedEntries(
      [
        event(1, "item.created", 'New work: "Reply" for agent-desk.'),
        event(2, "kernel.wake", "Woke for a heartbeat."),
        event(3, "item.reassigned", '"Reply" is now with agent-seo.'),
        event(3, "item.reassigned", '"Reply" is now with agent-seo.'),
      ],
      names,
    );
    expect(entries.map((entry) => entry.text)).toEqual([
      '"Reply" is now with SEO.',
      'New work: "Reply" for Client Delivery Desk.',
    ]);
  });

  it("folds identical lines in a row into one with a count, and tags suggestions", () => {
    const entries = feedEntries(
      [
        event(1, "shadow.planner", "Would: Asked the Director to break the outcome into work."),
        event(2, "shadow.planner", "Would: Asked the Director to break the outcome into work."),
        event(3, "board.updated", "agent-director now plans for the Director."),
        event(4, "kernel.mode", "Director 2.0 is off."),
      ],
      names,
    );
    expect(entries.map((entry) => [entry.text, entry.suggestion, entry.count])).toEqual([
      ["The Director is off.", false, 1],
      ["The Director agent now does the planning.", false, 1],
      ["Asked the Director to break the outcome into work.", true, 2],
    ]);
  });

  it("says times as clock times, never as raw timestamps", () => {
    const [entry] = feedEntries(
      [event(1, "item.requeued", '"Reply" will run again at 2026-10-30T10:42:00.000Z: busy')],
      names,
      () => "10:42 AM",
    );
    expect(entry!.text).toBe('"Reply" will run again at 10:42 AM: busy');
  });
});

describe("outcomeSuggestions", () => {
  it("suggests active goals, then stuck schedules first, skipping existing outcomes", () => {
    const suggestions = outcomeSuggestions({
      goals: [
        { title: "Weekly SEO report", status: "active" },
        { title: "Old goal", status: "done" },
      ],
      schedules: [
        { title: "Morning inbox sweep", enabled: true, lastRunStatus: "succeeded" },
        { title: "Correspondence backlog", enabled: true, lastRunStatus: "blocked" },
        { title: "Disabled thing", enabled: false, lastRunStatus: "never" },
        { title: "weekly seo report", enabled: true, lastRunStatus: "never" },
      ],
      existing: ["Morning inbox sweep"],
    });
    expect(suggestions).toEqual([
      { title: "Weekly SEO report", source: "From a goal" },
      { title: "Correspondence backlog", source: "From a schedule that is stuck" },
    ]);
  });
});

describe("cleanOutcomes", () => {
  it("keeps at most five distinct, non-blank outcomes", () => {
    expect(cleanOutcomes([" A ", "a", "", "B", "C", "D", "E", "F"])).toEqual([
      "A",
      "B",
      "C",
      "D",
      "E",
    ]);
  });
});

describe("budgetUsedPercent", () => {
  it("is null without a budget and capped at 100", () => {
    expect(
      budgetUsedPercent(makeBoard({ limits: { ...makeBoard().limits, dailyBudgetUsd: null } })),
    ).toBe(null);
    expect(budgetUsedPercent(makeBoard({ spentTodayUsd: 5 }))).toBe(25);
    expect(budgetUsedPercent(makeBoard({ spentTodayUsd: 50 }))).toBe(100);
  });
});

describe("voiceAsks", () => {
  const event = (
    sequence: number,
    kind: string,
    at: string,
    detail: string | null,
  ): DirectorEvent => ({
    sequence,
    at,
    kind,
    actor: "voice",
    itemId: null,
    initiativeId: null,
    laneAgentId: null,
    summary: 'Asked by voice, to finish on screen: "buy the domain"',
    detail,
  });

  it("turns refused voice requests into cards until marked done or a day old", () => {
    const now = Date.parse("2026-10-30T12:00:00Z");
    const asks = voiceAsks(
      [
        event(
          1,
          "voice.needs_screen",
          "2026-10-30T11:00:00Z",
          '{"utterance":"Buy the domain","why":"Spending"}',
        ),
        event(2, "voice.needs_screen", "2026-10-29T10:00:00Z", null),
        event(3, "voice.call", "2026-10-30T11:30:00Z", null),
        event(4, "voice.needs_screen", "2026-10-30T11:40:00Z", "not json"),
        event(5, "voice.needs_screen", "2026-10-30T11:50:00Z", null),
      ],
      new Set([5]),
      now,
    );
    expect(asks.map((ask) => [ask.sequence, ask.text, ask.why])).toEqual([
      [1, "Buy the domain", "Spending"],
      [4, 'Asked by voice, to finish on screen: "buy the domain"', null],
    ]);
  });
});

describe("suggestions", () => {
  const queued = makeItem({ id: itemId("s1"), spec: "Reply to Jo", state: "queued" });

  it("are queued items with an agent that Owner has not accepted, in suggest mode only", () => {
    const board = makeBoard({
      mode: "shadow",
      items: [
        queued,
        makeItem({ id: itemId("s2"), laneAgentId: null }),
        makeItem({ id: itemId("s3"), dispatchAcceptedAt: "2026-10-30T09:05:00.000Z" }),
        makeItem({ id: itemId("s4"), state: "running" }),
      ],
    });
    expect(suggestionItems(board, new Set()).waiting.map((item) => item.id)).toEqual(["s1"]);
    expect(suggestionItems({ ...board, mode: "live" }, new Set()).waiting).toEqual([]);
  });

  it("put aside stay aside until the Director changes what it asks for", () => {
    const aside = new Set([suggestionKey(queued)]);
    const same = makeBoard({ mode: "shadow", items: [queued] });
    expect(suggestionItems(same, aside)).toMatchObject({ waiting: [], aside: [{ id: "s1" }] });
    const changed = makeBoard({
      mode: "shadow",
      items: [{ ...queued, spec: "Reply to Jo and cc Sam" }],
    });
    expect(suggestionItems(changed, aside).waiting.map((item) => item.id)).toEqual(["s1"]);
  });
});

describe("itemsNeedingYou", () => {
  it("lists only questions for the owner, oldest question first", () => {
    const board = makeBoard({
      items: [
        makeItem({
          id: itemId("new"),
          state: "needs_owner",
          updatedAt: "2026-10-30T10:00:00.000Z",
        }),
        makeItem({ id: itemId("run"), state: "running" }),
        makeItem({
          id: itemId("old"),
          state: "needs_owner",
          updatedAt: "2026-10-30T08:00:00.000Z",
        }),
      ],
    });
    expect(itemsNeedingYou(board).map((item) => item.id)).toEqual(["old", "new"]);
  });
});

describe("boardHoldLabel", () => {
  it("says a paused board first, then why new work waits, and nothing for a running board", () => {
    expect(boardHoldLabel({ paused: true, hold: "daily_budget" })).toMatch(/paused/);
    expect(boardHoldLabel({ paused: false, hold: "host_memory" })).toMatch(/memory/);
    expect(boardHoldLabel({ paused: false, hold: null, questionsHold: true })).toMatch(
      /Only urgent work starts/,
    );
    expect(boardHoldLabel({ paused: false, hold: null })).toBeNull();
  });
});

describe("directorCommandErrorText", () => {
  it("says a known board error in plain words, and anything else as a connection problem", () => {
    expect(directorCommandErrorText(Cause.fail({ reason: "invalid_state" }))).toMatch(
      /moved on since this screen loaded/,
    );
    expect(directorCommandErrorText(Cause.fail({ reason: "something_new" }))).toMatch(
      /did not answer/,
    );
    expect(directorCommandErrorText(Cause.die(new Error("socket closed")))).toMatch(
      /did not answer/,
    );
  });
});

describe("suggestions put aside", () => {
  it("keeps the key short and tied to what the suggestion asks for", () => {
    const item = makeItem({ id: itemId("s1"), spec: "x".repeat(5000) });
    expect(suggestionKey(item)).toMatch(/^s1:[0-9a-z]+$/);
    expect(suggestionKey({ ...item, title: "Something else" })).not.toBe(suggestionKey(item));
  });

  it("reads a list saved before keys were shortened as today's keys", () => {
    const item = makeItem({ id: itemId("s1"), spec: "Reply to Jo" });
    const old = JSON.stringify([item.id, item.title, item.spec, item.laneAgentId]);
    expect(legacySuggestionsAside(JSON.stringify([old]))).toEqual([suggestionKey(item)]);
    expect(legacySuggestionsAside([old, 3, null, "not a key"])).toEqual([suggestionKey(item)]);
    expect(legacySuggestionsAside("not json")).toEqual([]);
    expect(legacySuggestionsAside(undefined)).toEqual([]);
  });
});

describe("directorNeeds", () => {
  const nowMs = Date.parse("2026-10-30T12:00:00.000Z");
  const suggestion = makeItem({ id: itemId("sug") });
  const board = makeBoard({
    mode: "shadow",
    items: [
      suggestion,
      makeItem({
        id: itemId("ask"),
        state: "needs_owner",
        question: "Send the invoice now?",
        updatedAt: "2026-10-30T10:00:00.000Z",
      }),
      makeItem({
        id: itemId("ok"),
        state: "needs_owner",
        questionKind: "allow",
        question: "Delete the old folder?",
        updatedAt: "2026-10-30T11:00:00.000Z",
      }),
      makeItem({ id: itemId("failed"), state: "failed", updatedAt: "2026-10-30T11:30:00.000Z" }),
      makeItem({ id: itemId("old"), state: "failed", updatedAt: "2026-10-28T11:30:00.000Z" }),
      makeItem({ id: itemId("run"), state: "running" }),
    ],
    waitingOnYou: {
      pullRequests: [{ repo: "acme/site", number: 7, title: "Fix the footer", url: "https://x/7" }],
      deferred: [],
      caps: { perScan: 2, perDay: 6, open: 4 },
      scannedAt: "2026-10-30T09:30:00.000Z",
    },
  });
  const input = { asideKeys: new Set<string>(), voiceDone: new Set<number>(), nowMs };

  it("lists every kind of thing waiting on the owner, in plain words", () => {
    expect(directorNeeds(board, input).map((need) => [need.label, need.text])).toEqual([
      ["Director suggests", suggestion.title],
      ["Director asks", "Send the invoice now?"],
      ["Director needs your OK", "Delete the old folder?"],
      ["Stopped, can run again", "Reply to this week's emails"],
      ["Pull request waits on you", "Fix the footer (acme/site #7)"],
    ]);
  });

  it("leaves out a suggestion that was put aside, and shows a changed question as new", () => {
    const aside = { ...input, asideKeys: new Set([suggestionKey(suggestion)]) };
    expect(directorNeeds(board, aside).some((need) => need.kind === "suggestion")).toBe(false);
    const before = directorNeeds(board, input).find((need) => need.key === "question:ask")!;
    const after = directorNeeds(
      {
        ...board,
        items: board.items.map((item) =>
          item.id === "ask" ? { ...item, question: "Send it to Jo instead?" } : item,
        ),
      },
      input,
    ).find((need) => need.key === "question:ask")!;
    expect(after.signature).not.toBe(before.signature);
  });
});

describe("todayHeadline", () => {
  it("counts what needs you and who is at work", () => {
    expect(todayHeadline(0, 0)).toBe("Nothing needs you.");
    expect(todayHeadline(1, 0)).toBe("1 thing needs you.");
    expect(todayHeadline(3, 2)).toBe("3 things need you. 2 at work.");
  });
});

describe("outcomeFromText", () => {
  it("uses the first line as the title and keeps a longer message as the detail", () => {
    expect(outcomeFromText("Answer the emails")).toEqual({
      _tag: "initiative.create",
      title: "Answer the emails",
    });
    expect(outcomeFromText("Answer the emails\nBy Friday")).toEqual({
      _tag: "initiative.create",
      title: "Answer the emails",
      detail: "Answer the emails\nBy Friday",
    });
    expect(outcomeFromText("x".repeat(250)).title).toHaveLength(200);
  });
});

describe("directorDigest", () => {
  const event = (at: string, detail: string | null): DirectorEvent => ({
    sequence: 9,
    at,
    kind: "digest.daily",
    actor: "system",
    itemId: null,
    initiativeId: null,
    laneAgentId: null,
    summary: "Done 1, doing 1, needs you 0.",
    detail,
  });
  const now = Date.parse("2026-11-03T14:00:00.000Z");

  it("shows today's digest with what was done and what is in hand", () => {
    const digest = directorDigest(
      {
        digest: event(
          "2026-11-03T12:01:00.000Z",
          JSON.stringify({ done: ["Fix the nightly job"], doing: ["Finish #12", 4], dryRun: true }),
        ),
      },
      now,
    );
    expect(digest).toEqual({
      at: "2026-11-03T12:01:00.000Z",
      summary: "Done 1, doing 1, needs you 0.",
      done: ["Fix the nightly job"],
      doing: ["Finish #12"],
      dryRun: true,
    });
  });

  it("hides an old digest, a missing one and survives unreadable detail", () => {
    expect(directorDigest({ digest: event("2026-11-01T12:00:00.000Z", null) }, now)).toBeNull();
    expect(directorDigest({}, now)).toBeNull();
    expect(
      directorDigest({ digest: event("2026-11-03T12:00:00.000Z", "{oops") }, now)?.done,
    ).toEqual([]);
  });
});

describe("itemWaitingOn", () => {
  const failed = { runtime: { status: "failed", lastErrorClass: "usage_limit" } };

  it("says whose move it is in the same words a thread row uses", () => {
    expect(itemWaitingOn(makeItem({ state: "needs_owner", questionKind: "allow" }), null)).toBe(
      "Waiting for your OK",
    );
    expect(itemWaitingOn(makeItem({ state: "needs_owner", questionKind: "run_again" }), null)).toBe(
      "Waiting for your answer",
    );
    expect(itemWaitingOn(makeItem({ state: "queued", holdReason: "waiting_for_slot" }), null)).toBe(
      "Waiting for a free slot",
    );
    expect(itemWaitingOn(makeItem({ state: "queued", holdReason: "backoff" }), null)).toBeNull();
  });

  it("reads a working item's conversation, and says nothing once the work is over", () => {
    expect(itemWaitingOn(makeItem({ state: "running" }), failed)).toBe("Stopped: usage limit");
    expect(itemWaitingOn(makeItem({ state: "running" }), { hasPendingUserInput: true })).toBe(
      "Waiting for your answer",
    );
    expect(itemWaitingOn(makeItem({ state: "running" }), null)).toBeNull();
    expect(
      itemWaitingOn(makeItem({ state: "running" }), { runtime: { status: "running" } }),
    ).toBeNull();
    expect(itemWaitingOn(makeItem({ state: "done" }), failed)).toBeNull();
  });
});

describe("splitDirectorNotNow", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const now = Date.parse("2026-11-20T12:00:00Z");
  const ask = makeItem({ id: itemId("ask-1"), state: "needs_owner" });
  const other = makeItem({ id: itemId("ask-2"), state: "needs_owner" });
  const putOff = (daysAgo: number) => [
    { key: directorNotNowKey("ask-1"), at: iso(now - daysAgo * DAY) },
  ];

  it("hides a question put off with Not Now", () => {
    const split = splitDirectorNotNow([ask, other], putOff(1), now);
    expect(split.shown.map((item) => item.id)).toEqual(["ask-2"]);
    expect(split.later.map((item) => item.id)).toEqual(["ask-1"]);
  });

  it("brings it back after three days", () => {
    expect(DIRECTOR_NOT_NOW_MS).toBe(3 * DAY);
    const split = splitDirectorNotNow([ask, other], putOff(3), now);
    expect(split.shown.map((item) => item.id)).toEqual(["ask-1", "ask-2"]);
    expect(split.later).toEqual([]);
  });

  it("ignores Not Now entries for task cards", () => {
    const split = splitDirectorNotNow([ask], [{ key: "thread:ask-1", at: iso(now) }], now);
    expect(split.shown).toHaveLength(1);
  });
});

describe("itemModelLine", () => {
  const fable = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-fable-5-2" };
  const model = {
    selection: fable,
    fallback: null,
    source: "guide" as const,
    modelName: "Fable 5.2",
    reason: "Planning: Judgement.",
  };
  const ranOn = {
    selection: { ...fable, instanceId: ProviderInstanceId.make("claude-2") },
    modelName: "Fable 5.2",
    accountName: "Claude 2",
    reason: "Claude 2 has more room.",
    runId: "run-1",
    at: "2026-11-21T00:00:00.000Z",
  };

  it("names the model and account a run started on, with the job kind", () => {
    expect(
      itemModelLine(makeItem({ state: "running", jobKind: "planning", model, ranOn })),
    ).toEqual({ text: "Fable 5.2 on Claude 2: Planning", reason: "Claude 2 has more room." });
  });

  it("includes reasoning effort on both running and queued items when selected", () => {
    const modelWithEffort = {
      ...model,
      selection: { ...fable, options: [{ id: "effort", value: "high" }] },
    };
    const ranOnWithEffort = {
      ...ranOn,
      selection: {
        ...ranOn.selection,
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      },
    };
    expect(
      itemModelLine(
        makeItem({
          state: "running",
          jobKind: "build",
          model: modelWithEffort,
          ranOn: ranOnWithEffort,
        }),
      ),
    ).toEqual({
      text: "Fable 5.2 · Extra High on Claude 2: Build",
      reason: "Claude 2 has more room.",
    });
    expect(
      itemModelLine(
        makeItem({
          state: "queued",
          jobKind: "planning",
          model: modelWithEffort,
          ranOn: ranOnWithEffort,
        }),
      ),
    ).toEqual({
      text: "Fable 5.2 · High: Planning",
      reason: "Planning: Judgement.",
    });
    expect(
      itemModelLine(
        makeItem({
          state: "queued",
          jobKind: "build",
          model: {
            ...model,
            selection: {
              ...fable,
              options: [
                { id: "effort", value: "high" },
                { id: "fastMode", value: true },
              ],
            },
          },
        }),
      ),
    ).toEqual({
      text: "Fable 5.2 · High · Fast: Build",
      reason: "Planning: Judgement.",
    });
  });

  it("shows the planned model while the item waits for a run", () => {
    expect(itemModelLine(makeItem({ state: "queued", jobKind: "planning", model, ranOn }))).toEqual(
      { text: "Fable 5.2: Planning", reason: "Planning: Judgement." },
    );
  });

  it("is none for an item on its agent's own model", () => {
    expect(itemModelLine(makeItem({ state: "queued" }))).toBeNull();
  });
});

describe("outcomeChips", () => {
  const added = makeInitiative();
  const nowMs = Date.parse(added.createdAt) + 60_000;
  const names = new Map([
    ["agent-marketing", "Acme Studio Marketing"],
    ["agent-platform", "Platform Engineering"],
  ]);

  it("names how many items an outcome became and whose lanes they are in", () => {
    const board = makeBoard({
      initiatives: [added],
      items: [
        makeItem({ id: itemId("a"), laneAgentId: "agent-marketing" }),
        makeItem({ id: itemId("b"), laneAgentId: "agent-marketing" }),
        makeItem({ id: itemId("c"), laneAgentId: "agent-platform" }),
        makeItem({ id: itemId("d"), state: "cancelled", laneAgentId: "agent-desk" }),
        makeItem({ id: itemId("e"), initiativeId: initiativeId("other") }),
      ],
    });
    expect(outcomeChips(board, names, nowMs)).toEqual([
      {
        initiativeId: added.id,
        createdAt: added.createdAt,
        label: "Added: 3 Items for Acme Studio Marketing and Platform Engineering",
        title: added.title,
        planning: false,
      },
    ]);
  });

  it("says the Director is still planning before any item exists", () => {
    const board = makeBoard({ initiatives: [added], items: [] });
    expect(outcomeChips(board, names, nowMs)[0]?.label).toBe("Added: Planning Items");
    const one = makeBoard({ initiatives: [added], items: [makeItem({ laneAgentId: null })] });
    expect(outcomeChips(one, names, nowMs)[0]?.label).toBe("Added: 1 Item");
  });

  it("leaves out cancelled outcomes and those older than a week", () => {
    const board = makeBoard({
      initiatives: [added, makeInitiative({ id: initiativeId("gone"), status: "cancelled" })],
      items: [],
    });
    expect(outcomeChips(board, names, nowMs)).toHaveLength(1);
    expect(outcomeChips(board, names, nowMs + 8 * 24 * 60 * 60 * 1000)).toEqual([]);
  });
});

describe("groupItemsByAgent", () => {
  it("keeps each agent once in first-card order, its cards in order, and unassigned work last", () => {
    const loose = makeItem({ id: itemId("loose"), laneAgentId: null, requestedByAgentId: null });
    const a1 = makeItem({ id: itemId("a1"), laneAgentId: "agent-a" });
    const b1 = makeItem({ id: itemId("b1"), laneAgentId: "agent-b" });
    const a2 = makeItem({ id: itemId("a2"), laneAgentId: "agent-a" });
    // With no agent on it yet, a request sits with the agent that asked for it.
    const asked = makeItem({
      id: itemId("asked"),
      laneAgentId: null,
      requestedByAgentId: "agent-b",
    });
    const groups = groupItemsByAgent([loose, a1, b1, a2, asked]);
    expect(groups.map((group) => [group.agentId, group.items.map((item) => item.id)])).toEqual([
      ["agent-a", ["a1", "a2"]],
      ["agent-b", ["b1", "asked"]],
      [null, ["loose"]],
    ]);
  });

  it("returns nothing for no cards", () => {
    expect(groupItemsByAgent([])).toEqual([]);
  });
});

describe("closing a stopped card", () => {
  it("hides only that revision, so a retry that stops again shows a fresh card", () => {
    const stopped = makeItem({ id: itemId("s1"), state: "failed", revision: 3 });
    const other = makeItem({ id: itemId("s2"), state: "failed", revision: 1 });
    const closed = new Set([directorClosedKey(stopped)]);
    expect(withoutClosed([stopped, other], closed).map((item) => item.id)).toEqual(["s2"]);
    expect(withoutClosed([{ ...stopped, revision: 4 }], closed)).toHaveLength(1);
    // Never the same entry as Not Now on the item's question.
    expect(directorClosedKey(stopped)).not.toBe(directorNotNowKey(stopped.id));
  });
});

describe("primaryAnswerKey", () => {
  it("leads with the first answer that is not Cancel", () => {
    const item = makeItem({ state: "needs_owner", questionKind: "confirm_done" });
    expect(primaryAnswerKey(answerChoices(item))).toBe("approve");
    expect(
      primaryAnswerKey(
        answerChoices({ ...item, questionKind: "run_again", questionChoices: ["Use B", "Use A"] }),
      ),
    ).toBe("choice-0");
    expect(primaryAnswerKey([{ key: "cancel", decision: "cancel", label: "Cancel" }])).toBeNull();
  });
});

describe("shared department batch helpers", () => {
  it("groups waiting items by department and computes matching batch keys and choices", () => {
    const profiles = new Map([
      [
        "eng-1",
        { id: "eng-1", org: { company: "Acme", department: "Engineering", reportsTo: null } },
      ],
      [
        "ops-1",
        { id: "ops-1", org: { company: "Acme", department: "Operations", reportsTo: null } },
      ],
    ]);
    const a = makeItem({
      id: itemId("a"),
      state: "needs_owner",
      laneAgentId: "eng-1",
      questionKind: "allow",
      question: "Ship patch A?",
    });
    const b = makeItem({
      id: itemId("b"),
      state: "needs_owner",
      laneAgentId: "eng-1",
      questionKind: "allow",
      question: "Ship patch B?",
    });
    const c = makeItem({
      id: itemId("c"),
      state: "needs_owner",
      laneAgentId: "ops-1",
      question: "Pick vendor",
      questionChoices: ["Vendor 1", "Vendor 2"],
    });
    const groups = needsByDepartment([c, b, a], profiles, "Acme");
    expect(groups.map((g) => [g.department, g.members.length])).toEqual([
      ["Engineering", 2],
      ["Operations", 1],
    ]);
    expect(batchKey(a)).toBe(batchKey(b));
    expect(batchKey(a)).not.toBe(batchKey(c));
    expect(batchChoices([a, b]).map((choice) => choice.decision)).toEqual(["approve", "cancel"]);
  });
});
