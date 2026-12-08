import { assert, describe, it } from "@effect/vitest";
import type { DirectorBoard, DirectorItem } from "@t3tools/contracts";

import {
  confirm,
  isNo,
  isRequest,
  isYes,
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

  it("does not read a bare stop, cancel or never mind as a change", () => {
    for (const text of ["stop", "cancel", "cancel that", "never mind", "what's blocked"])
      assert.strictEqual(parseChangeIntent(text), null);
  });
});

describe("never by voice", () => {
  it("names spending, deleting, client sends and secrets, and lets questions through", () => {
    assert.strictEqual(neverByVoice("Buy more storage"), "spending");
    assert.strictEqual(neverByVoice("send the gallery link to the client"), "client_send");
    assert.strictEqual(neverByVoice("delete the old drafts"), "deleting");
    assert.strictEqual(neverByVoice("what's the API key for Missive"), "secrets");
    assert.strictEqual(neverByVoice("fix the error message on the login page"), null);
    assert.strictEqual(neverByVoice("in order to ship, refresh the docs"), null);
    assert.isTrue(isRequest("Send the invoice"));
    assert.isTrue(isRequest("Can you email the client?"));
    assert.deepStrictEqual(parseChangeIntent("Could you pause the board?"), { tool: "pause_all" });
    assert.isFalse(isRequest("Did we send the invoice?"));
  });
});

describe("yes and no", () => {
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
      title: "Send the Chauna gallery link",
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
    assert.strictEqual(resolve("approve the chauna gallery").kind, "screen");
    assert.strictEqual(resolve("retry the chauna gallery").kind, "screen");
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
