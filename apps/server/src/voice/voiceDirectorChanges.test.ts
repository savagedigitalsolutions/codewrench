import { assert, describe, it } from "@effect/vitest";
import type { DirectorBoard, DirectorItem } from "@t3tools/contracts";

import {
  confirm,
  isCorrection,
  isNo,
  asksToBeTold,
  isRequest,
  isYes,
  isDirectedConfirmation,
  neverByVoice,
  parseChangeIntent,
  resolveChange,
  toCommand,
  type PendingChange,
} from "./voiceDirectorChanges.ts";

const time = "2026-10-30T09:00:00.000Z";
const item = (patch: Partial<DirectorItem> & Pick<DirectorItem, "id" | "title">): DirectorItem =>
  ({
    initiativeId: null,
    parentItemId: null,
    projectId: null,
    spec: "",
    acceptance: [],
    laneAgentId: null,
    state: "queued",
    priority: "normal",
    origin: "owner",
    attempts: 0,
    maxAttempts: 3,
    dependsOn: [],
    threadId: null,
    runId: null,
    expectedMinutes: 30,
    startedAt: null,
    lastProgressAt: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
    holdReason: null,
    question: null,
    questionKind: null,
    lastError: null,
    costUsd: 0,
    budgetCapUsd: null,
    createdAt: time,
    updatedAt: time,
    revision: 0,
    ...patch,
  }) as DirectorItem;
const board = (items: ReadonlyArray<DirectorItem>, paused = false) =>
  ({
    mode: "live",
    directorAgentId: null,
    paused,
    hold: null,
    limits: { globalConcurrency: 4, dailyBudgetUsd: null, hostMemoryAdmissionPercent: 85 },
    spentTodayUsd: 0,
    initiatives: [],
    items,
    lanes: [],
    standingRules: [],
    recentEvents: [],
    sequence: 0,
    generatedAt: time,
  }) as DirectorBoard;
const agents = [
  { id: "desk", name: "Client Delivery Desk" },
  { id: "scraper", name: "Skill Scraper" },
];
const id = (value: string) => value as DirectorItem["id"];

describe("parseChangeIntent", () => {
  it("recognises the change tools", () => {
    assert.deepStrictEqual(parseChangeIntent("Pause everything."), { tool: "pause_all" });
    assert.deepStrictEqual(parseChangeIntent("stop all work"), { tool: "pause_all" });
    assert.deepStrictEqual(parseChangeIntent("Resume the director"), { tool: "resume_all" });
    assert.deepStrictEqual(parseChangeIntent("Cancel the backlog sweep"), {
      tool: "cancel_item",
      query: "backlog sweep",
    });
    assert.deepStrictEqual(parseChangeIntent("run the pricing page again"), {
      tool: "retry_item",
      query: "pricing page",
    });
    assert.deepStrictEqual(parseChangeIntent("Approve the gallery check"), {
      tool: "answer_escalation",
      query: "gallery check",
    });
    assert.deepStrictEqual(parseChangeIntent("Ask the skill scraper to refresh the skills list"), {
      tool: "dispatch_item",
      agent: "the skill scraper",
      task: "refresh the skills list",
    });
    assert.deepStrictEqual(parseChangeIntent("Add a task to tidy the release notes"), {
      tool: "dispatch_item",
      agent: null,
      task: "tidy the release notes",
    });
  });

  it("leaves a change with a condition or an exception to the model", () => {
    for (const text of ["Pause everything", "Pause everything for a minute, please"])
      assert.deepEqual(parseChangeIntent(text), { tool: "pause_all" }, text);
    assert.deepEqual(parseChangeIntent("Resume everything now"), { tool: "resume_all" });
    for (const text of [
      "Pause everything except the gallery page",
      "Resume everything but the album",
      "Approve the album but not the prints",
      "Cancel the gallery page unless it is nearly done",
      "Retry the export instead of the upload",
    ])
      assert.isNull(parseChangeIntent(text), text);
  });

  it.each([
    "Pause all the agents",
    "Pause all of them",
    "Stop all the agents",
    "Stop all of the work for now",
    "Freeze every agent, please",
    "Okay then, pause everything",
    "Alright, hold all our jobs",
  ])("pauses the whole board for: %s", (text) => {
    assert.deepEqual(parseChangeIntent(text), { tool: "pause_all" });
  });

  it("knows the whole board from part of it", () => {
    assert.deepEqual(parseChangeIntent("Resume all of them"), { tool: "resume_all" });
    for (const text of [
      "Pause all the agents on the album",
      "Pause all of them except the gallery page",
      "Pause all of the gallery jobs",
      "Cancel all of them",
      "Retry all the jobs",
    ])
      assert.isNull(parseChangeIntent(text), text);
  });

  it("takes an if in a title for part of the name, and any other for a condition", () => {
    const titles = ["Refund if it rains", "Gallery page"];
    assert.deepEqual(parseChangeIntent("Cancel the refund if it rains", false, titles), {
      tool: "cancel_item",
      query: "refund if it rains",
    });
    for (const text of [
      "Cancel the refund if it rains unless it has started",
      "Cancel the gallery page if it rains",
    ])
      assert.isNull(parseChangeIntent(text, false, titles), text);
  });

  it("does not read a bare stop, cancel or never mind as a change", () => {
    for (const text of ["stop", "cancel", "cancel that", "never mind", "what's blocked"])
      assert.strictEqual(parseChangeIntent(text), null);
  });
});

describe("never by voice", () => {
  it("tells words that only want an answer from words that want something done", () => {
    for (const text of [
      "Director, tell me what we should do with the failed contact import",
      "Tell me about the studio banner",
      "Explain why it stopped",
      "Tell me what is blocked and why",
    ])
      assert.isTrue(asksToBeTold(text), text);
    for (const text of [
      "Tell Sam what we decided",
      "Tell me what is blocked and close it",
      "Tell me when it is done",
      "Close the import",
      "Can you email the client?",
    ])
      assert.isFalse(asksToBeTold(text), text);
  });

  it("names spending, deleting, client sends and secrets, and lets questions through", () => {
    assert.strictEqual(neverByVoice("Buy more storage"), "spending");
    assert.strictEqual(neverByVoice("send the gallery link to the client"), "client_send");
    assert.strictEqual(neverByVoice("delete the old drafts"), "deleting");
    assert.strictEqual(neverByVoice("what's the API key for Postbox"), "secrets");
    assert.strictEqual(neverByVoice("fix the error message on the login page"), null);
    assert.strictEqual(neverByVoice("in order to ship, refresh the docs"), null);
    assert.isTrue(isRequest("Send the invoice"));
    assert.isTrue(isRequest("Can you email the client?"));
    assert.deepStrictEqual(parseChangeIntent("Could you pause the board?"), { tool: "pause_all" });
    assert.isFalse(isRequest("Did we send the invoice?"));
  });
});

describe("yes and no", () => {
  it("requires an unqualified instruction addressed to the Director", () => {
    for (const text of ["Director, confirm.", "Hey Director, go ahead", "Director yes do it"])
      assert.isTrue(isDirectedConfirmation(text), text);
    for (const text of [
      "Yes",
      "Sure",
      "Yes go ahead",
      "Confirm",
      "Director, confirm?",
      "Director, confirm, Robin",
      "Director, confirm if safe",
      '"Director, confirm"',
      "Type Director confirm",
    ])
      assert.isFalse(isDirectedConfirmation(text), text);
  });

  it("hears a plain yes, and not a hedged one", () => {
    for (const text of ["Yes.", "yeah go ahead", "Do it", "okay do it", "Confirm"])
      assert.isTrue(isYes(text), text);
    for (const text of [
      "yes but wait",
      "no",
      "not yet",
      "maybe",
      "yes, no",
      "yes, cancel that",
      "yes, only if it is free",
      "yes tomorrow",
    ])
      assert.isFalse(isYes(text), text);
  });

  it("treats stop and never mind as no, but cancel X as a new request", () => {
    for (const text of ["Stop", "never mind", "Cancel that", "no thanks", "hold on"])
      assert.isTrue(isNo(text), text);
    assert.isFalse(isNo("cancel the backlog sweep"));
    assert.isFalse(isNo("stop all the agents"));
    assert.isTrue(isNo("stop all of that"));
    for (const text of [
      "No I meant the Garden Log one",
      "no, I was asking about the other project",
      "wait, I meant Friday",
      "no, the other one",
    ])
      // Still a no to whatever is waiting: only where nothing is does the correction matter.
      assert.deepEqual([isNo(text), isCorrection(text)], [true, true], text);
    for (const text of [
      "no, I said stop",
      "no I meant don't do it",
      "no, I mean cancel that",
      "no",
    ])
      assert.deepEqual([isNo(text), isCorrection(text)], [true, false], text);
  });
});

describe("confirm(token)", () => {
  const pending: PendingChange = {
    token: "t1",
    call: { tool: "pause_all" },
    readBack: "I'll pause the Director.",
    heardAtReadBack: 3,
    expiresAt: 60_000,
  };
  it("needs the waiting token, a new utterance since the read-back, and under a minute", () => {
    assert.strictEqual(confirm(pending, "t1", 4, 59_000), "confirmed");
    assert.strictEqual(confirm(pending, "t1", 3, 10_000), "no_new_speech");
    assert.strictEqual(confirm(pending, "t1", 4, 60_001), "expired");
    assert.strictEqual(confirm(pending, "other", 4, 10_000), "unknown_token");
    assert.strictEqual(confirm(null, "t1", 4, 10_000), "unknown_token");
  });
});

describe("resolveChange", () => {
  const sample = board([
    item({
      id: id("send"),
      title: "Send the Marlo gallery link",
      state: "needs_owner",
      questionKind: "allow",
      question: "May I send it?",
    }),
    item({
      id: id("check"),
      title: "Check the album proofs",
      state: "needs_owner",
      questionKind: "confirm_done",
    }),
    item({ id: id("failed"), title: "Refresh the pricing page", state: "failed" }),
    item({ id: id("run"), title: "Clear the correspondence backlog", state: "running" }),
  ]);
  const resolve = (text: string) => resolveChange(parseChangeIntent(text)!, text, sample, agents);

  it("never approves a hard stop by voice", () => {
    assert.strictEqual(resolve("approve the marlo gallery").kind, "screen");
    assert.strictEqual(resolve("retry the marlo gallery").kind, "screen");
  });

  it("maps each change to the board command the screen uses", () => {
    const approve = resolve("approve the album proofs");
    assert.strictEqual(approve.kind, "call");
    if (approve.kind === "call")
      assert.deepStrictEqual(toCommand(approve.call), {
        _tag: "item.answer",
        itemId: id("check"),
        decision: "approve",
      });
    const retry = resolve("retry the pricing page");
    if (retry.kind === "call")
      assert.deepStrictEqual(toCommand(retry.call), { _tag: "item.retry", itemId: id("failed") });
    else assert.fail("expected a retry");
    const cancel = resolve("cancel the correspondence backlog");
    if (cancel.kind === "call") {
      assert.deepStrictEqual(toCommand(cancel.call), { _tag: "item.cancel", itemId: id("run") });
      assert.isTrue(cancel.call.tool === "cancel_item" && cancel.call.running);
    } else assert.fail("expected a cancel");
  });

  it("finds the agent a request names, and leaves other phrasing to the Director's thread", () => {
    const named = resolve("Have the client delivery desk chase the Kim album");
    assert.deepStrictEqual(named.kind === "call" ? toCommand(named.call) : named, {
      _tag: "item.create",
      title: "Chase the kim album",
      spec: 'Asked for by voice: "Have the client delivery desk chase the Kim album"',
      laneAgentId: "desk",
    });
    assert.strictEqual(resolve("have a look at the logs").kind, "not_mine");
  });

  it("requires one exact existing assignee and a live reference for a handoff", () => {
    const text = "Assign that one to the Client Delivery Desk";
    const change = parseChangeIntent(text)!;
    const context = { lastReferencedItemId: id("check") };
    assert.equal(resolveChange(change, text, sample, agents).kind, "say");
    assert.equal(
      resolveChange(
        change,
        text,
        sample,
        [...agents, { id: "twin", name: agents[0]!.name }],
        context,
      ).kind,
      "say",
    );
    const result = resolveChange(change, text, sample, agents, context);
    assert.deepEqual(result.kind === "call" && toCommand(result.call), {
      _tag: "item.reassign",
      itemId: id("check"),
      laneAgentId: "desk",
    });
    for (const command of ["Approve it", "Decline that one", "Retry it", "Make the call", text]) {
      const stale = resolveChange(parseChangeIntent(command)!, command, sample, agents, {
        lastReferencedItemId: id("gone"),
      });
      assert.equal(stale.kind, "say", command);
    }
  });

  it("asks which one when several items match", () => {
    const twins = board([
      item({ id: id("a"), title: "Gallery for Sam", state: "failed" }),
      item({ id: id("b"), title: "Gallery for Kim", state: "failed" }),
    ]);
    const result = resolveChange(
      parseChangeIntent("retry gallery")!,
      "retry gallery",
      twins,
      agents,
    );
    assert.deepStrictEqual(result, {
      kind: "say",
      speech: "I found 2 matches: Gallery for Sam, Gallery for Kim. Which one?",
    });
  });
});

describe("Wave 4 voiceDirectorChanges extensions", () => {
  it("parses pronoun approvals, declines, and per-agent pause/resume", () => {
    assert.deepStrictEqual(parseChangeIntent("approve it"), {
      tool: "answer_escalation",
      query: null,
    });
    assert.deepStrictEqual(parseChangeIntent("go ahead"), {
      tool: "answer_escalation",
      query: null,
    });
    assert.deepStrictEqual(parseChangeIntent("decline the gallery check"), {
      tool: "answer_escalation",
      query: "gallery check",
      decision: "cancel",
    });
    assert.deepStrictEqual(parseChangeIntent("deny it"), {
      tool: "answer_escalation",
      query: null,
      decision: "cancel",
    });
    assert.deepStrictEqual(parseChangeIntent("pause Client Delivery Desk"), {
      tool: "pause_agent",
      agent: "client delivery desk",
    });
    assert.deepStrictEqual(parseChangeIntent("resume Client Delivery Desk"), {
      tool: "resume_agent",
      agent: "client delivery desk",
    });
  });

  it("resolves pronoun approvals using lastReferencedItemId, declines, and per-agent lane toggles", () => {
    const sample = board([
      item({
        id: id("first"),
        title: "Check the album proofs",
        state: "needs_owner",
        questionKind: "confirm_done",
      }),
      item({
        id: id("second"),
        title: "Verify footer copy",
        state: "needs_owner",
        questionKind: "confirm_done",
      }),
    ]);

    const byRef = resolveChange(parseChangeIntent("approve it")!, "approve it", sample, agents, {
      lastReferencedItemId: id("second"),
    });
    assert.strictEqual(byRef.kind, "call");
    if (byRef.kind === "call") {
      assert.deepStrictEqual(toCommand(byRef.call), {
        _tag: "item.answer",
        itemId: id("second"),
        decision: "approve",
      });
    }

    const declined = resolveChange(
      parseChangeIntent("decline the album proofs")!,
      "decline the album proofs",
      sample,
      agents,
    );
    assert.strictEqual(declined.kind, "call");
    if (declined.kind === "call") {
      assert.deepStrictEqual(toCommand(declined.call), {
        _tag: "item.answer",
        itemId: id("first"),
        decision: "cancel",
        note: "Declined by voice.",
      });
    }

    const pauseAgent = resolveChange(
      parseChangeIntent("pause Client Delivery Desk")!,
      "pause Client Delivery Desk",
      sample,
      agents,
    );
    assert.strictEqual(pauseAgent.kind, "call");
    if (pauseAgent.kind === "call") {
      assert.deepStrictEqual(toCommand(pauseAgent.call), {
        _tag: "lane.update",
        agentId: "desk",
        paused: true,
      });
    }
  });
});

describe("neverByVoice conversational false-positive guards", () => {
  it("does not block discussing an expired subscription or switching model providers", () => {
    assert.isNull(
      neverByVoice(
        "I think our codex subscription expired so you can switch it to neon or the local qwen4 model",
      ),
    );
    assert.isNull(neverByVoice("she never responded to my last message"));
    assert.isNull(neverByVoice("check the pricing page item"));
    assert.isNull(neverByVoice("drop it and move on"));
  });

  it("still blocks genuine spending, billing, client send, secret, and deletion requests", () => {
    assert.strictEqual(neverByVoice("renew our codex subscription"), "spending");
    assert.strictEqual(neverByVoice("upgrade our plan"), "spending");
    assert.strictEqual(neverByVoice("pay the invoice"), "spending");
    assert.strictEqual(neverByVoice("change our pricing"), "spending");
    assert.strictEqual(neverByVoice("Send the Marlo gallery link"), "client_send");
    assert.strictEqual(neverByVoice("reply to the client"), "client_send");
    assert.strictEqual(neverByVoice("delete the old drafts"), "deleting");
    assert.strictEqual(neverByVoice("drop the tables"), "deleting");
    assert.strictEqual(neverByVoice("what's the API key for Postbox"), "secrets");
  });
});

describe("a new item's name", () => {
  it.each([
    ["Add an item to the board called test the new menu", "test the new menu"],
    ["Create a task on the board named check the footer", "check the footer"],
    ["Add an item called test the new menu to the board", "test the new menu"],
    ["Add a task to check the footer", "check the footer"],
    ["Add an item to the board room wall", "the board room wall"],
  ])("%s", (said, task) => {
    assert.deepEqual(parseChangeIntent(said, true), { tool: "dispatch_item", agent: null, task });
  });

  it("is read as before outside a natural call", () => {
    const said = "Add an item to the board called test the new menu";
    assert.deepEqual(parseChangeIntent(said), {
      tool: "dispatch_item",
      agent: null,
      task: "the board called test the new menu",
    });
  });
});
