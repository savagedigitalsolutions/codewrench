import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  ThreadId,
  type AgentApproval,
  type DirectorBoard,
  type DirectorItem,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as AgentApprovals from "../agents/AgentApprovals.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import * as ModelShares from "../provider/ModelShares.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { CUT_OFF_COMMAND, MAYBE_DONE } from "./voiceCallBack.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import * as VoiceLock from "./VoiceLock.ts";
import { OWN_VOICE } from "./voiceOwnEcho.ts";

const time = "2026-10-30T09:00:00.000Z";
const now = Date.parse(time);

const item = (patch: Partial<DirectorItem> & Pick<DirectorItem, "id" | "title">): DirectorItem =>
  ({
    initiativeId: null,
    parentItemId: null,
    projectId: null,
    spec: "",
    acceptance: [],
    laneAgentId: "desk",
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

const board = (items: ReadonlyArray<DirectorItem>, patch: Partial<DirectorBoard> = {}) =>
  ({
    mode: "live",
    directorAgentId: null,
    paused: false,
    hold: null,
    limits: { globalConcurrency: 4, dailyBudgetUsd: 20, hostMemoryAdmissionPercent: 85 },
    spentTodayUsd: 4.2,
    initiatives: [],
    items,
    lanes: [],
    recentEvents: [],
    sequence: 0,
    generatedAt: time,
    ...patch,
  }) as DirectorBoard;

const names = new Map([["desk", "Client Delivery Desk"]]);

const sample = board([
  item({
    id: "item-1" as DirectorItem["id"],
    title: "Clear the correspondence backlog",
    state: "running",
    startedAt: "2026-10-30T08:48:00.000Z",
  }),
  item({
    id: "item-2" as DirectorItem["id"],
    title: "Send the Marlo gallery link",
    state: "needs_owner",
    question: "May I send the gallery link to the client?",
    questionKind: "allow",
  }),
  item({
    id: "item-3" as DirectorItem["id"],
    title: "Refresh the pricing page",
    holdReason: "dependencies",
  }),
  item({
    id: "item-4" as DirectorItem["id"],
    title: "Queue filler",
    holdReason: "waiting_for_slot",
  }),
]);

describe("parseReadIntent", () => {
  it("maps everyday questions to the three read tools", () => {
    for (const text of ["What's blocked?", "Is anything stuck", "What do you need from me?"])
      assert.deepStrictEqual(VoiceDirectorTools.parseReadIntent(text), { tool: "whats_blocked" });
    for (const text of ["Give me the status.", "How are things going?", "Catch me up"])
      assert.deepStrictEqual(VoiceDirectorTools.parseReadIntent(text), { tool: "board_status" });
    assert.deepStrictEqual(
      VoiceDirectorTools.parseReadIntent("How's the correspondence backlog going?"),
      {
        tool: "item_detail",
        query: "correspondence backlog",
      },
    );
    assert.deepStrictEqual(VoiceDirectorTools.parseReadIntent("Tell me about the pricing page"), {
      tool: "item_detail",
      query: "pricing page",
    });
  });

  it("leaves requests that are not board questions to the Director's thread", () => {
    for (const text of ["Draft a reply to Sam", "thanks", "", "Have the desk clear the inbox"])
      assert.strictEqual(VoiceDirectorTools.parseReadIntent(text), null);
  });
});

describe("read tools", () => {
  it("board_status says what runs, for how long, what waits and today's spend", () => {
    const speech = VoiceDirectorTools.boardStatus(sample, names, now);
    assert.include(speech, "The Director is running.");
    assert.include(
      speech,
      "1 item running: Clear the correspondence backlog with Client Delivery Desk for 12 minutes.",
    );
    assert.include(speech, "2 items queued.");
    assert.include(speech, "1 item needs you: Send the Marlo gallery link.");
    assert.include(speech, "Spent $4.20 of $20.00 today.");
    assert.include(
      VoiceDirectorTools.boardStatus(board([], { paused: true, mode: "shadow" }), names, now),
      "only records what it would do, and paused.",
    );
  });

  it("whats_blocked puts Sam's questions first and skips work only waiting for a slot", () => {
    const speech = VoiceDirectorTools.whatsBlocked(sample);
    assert.strictEqual(
      speech,
      "Send the Marlo gallery link needs you: May I send the gallery link to the client? Refresh the pricing page is waiting: earlier work is not done yet.",
    );
    assert.strictEqual(
      VoiceDirectorTools.whatsBlocked(board([], { hold: "daily_budget" })),
      "No new work starts: today's budget is used up.",
    );
    assert.strictEqual(
      VoiceDirectorTools.whatsBlocked(board([])),
      "Nothing is blocked, and nothing needs you.",
    );
  });

  it("item_detail finds an item by spoken words and asks when several match", () => {
    assert.strictEqual(
      VoiceDirectorTools.itemDetail(sample, "correspondence backlog", names, now),
      "Clear the correspondence backlog is running, with Client Delivery Desk. It started 12 minutes ago; it should take about 30 minutes.",
    );
    assert.include(
      VoiceDirectorTools.itemDetail(sample, "marlo", names, now),
      "The question: May I send the gallery link to the client?",
    );
    const twins = board([
      item({ id: "a" as DirectorItem["id"], title: "Gallery for Sam" }),
      item({ id: "b" as DirectorItem["id"], title: "Gallery for Kim" }),
    ]);
    assert.strictEqual(
      VoiceDirectorTools.itemDetail(twins, "gallery", names, now),
      "I found 2 matches: Gallery for Sam and Gallery for Kim. Which one?",
    );
    assert.strictEqual(
      VoiceDirectorTools.itemDetail(sample, "tax return", names, now),
      "I couldn't find work called tax return on the board.",
    );
  });
});

const agent = (
  id: string,
  name: string,
  primaryThreadId: string | null = null,
): WorkspaceAgent => ({
  profile: {
    id,
    name,
    description: "",
    instructions: "",
    color: "#ffffff",
    pinned: false,
    projectKey: "",
    runtimeMode: "inherit",
    modelSelection: null,
  },
  revision: 0,
  archive: null,
  recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
  memories: [],
  primaryThreadId,
  archivedAt: null,
  updatedAt: time,
});

const layer = (voiceDirectorCall: boolean, sharedBrowser = false, enabled = true, shadow = false) =>
  VoiceDirectorTools.layer.pipe(
    Layer.provideMerge(DirectorStore.layer),
    Layer.provideMerge(AgentWorkspace.layer),
    Layer.provideMerge(
      ServerSettingsService.layerTest({
        director2: { voiceDirectorCall, enabled, sharedBrowser, shadow },
      }),
    ),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
  );

describe("VoiceDirectorTools service", () => {
  it.effect.each([
    "Director, open the shared browser.",
    "Open the shared browser",
    "Can you open up the shared browser?",
    "Show me the browser",
  ])("opens the shared browser's live screen for %s", (words) =>
    Effect.gen(function* () {
      yield* changeSetup;
      const call = yield* fakeCall("shared-browser-on");
      const opened = yield* call.say(words);
      assert.equal(opened.tool, "open_screen_action");
      assert.equal(opened.speech, "Opening the shared browser on your screen now.");
      assert.deepEqual(opened.actions, [
        {
          kind: "open_visual",
          label: "Open Shared Browser",
          detail: "Live shared browser",
          autoOpen: true,
          computerId: "shared-browser",
        },
      ]);
    }).pipe(Effect.provide(layer(true, true))),
  );
  it.effect("says the shared browser is switched off instead of opening something else", () =>
    Effect.gen(function* () {
      yield* changeSetup;
      const call = yield* fakeCall("shared-browser-off");
      const off = yield* call.say("Director, open the shared browser");
      assert.include(off.speech, "switched off");
      assert.lengthOf(off.actions ?? [], 0);
    }).pipe(Effect.provide(layer(true))),
  );
  it.effect("answers a board question from the board, with no model turn", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const agents = yield* AgentWorkspace.AgentWorkspace;
      yield* agents.save({ agent: agent("desk", "Client Delivery Desk"), expectedRevision: 0 });
      yield* agents.save({
        agent: agent("chief", "Director", "thread-chief"),
        expectedRevision: 0,
      });
      const store = yield* DirectorStore.DirectorStore;
      yield* store.command({ _tag: "board.update", directorAgentId: "chief" }, "owner");
      yield* store.command(
        {
          _tag: "item.create",
          title: "Clear the correspondence backlog",
          spec: "",
          laneAgentId: "desk",
        },
        "owner",
      );
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;

      const started = yield* tools.turn({ callId: "call-0001", action: "start" });
      assert.strictEqual(started.directorThreadId, "thread-chief");
      assert.strictEqual(started.directorName, "Director");

      const status = yield* tools.turn({
        callId: "call-0001",
        action: "utterance",
        text: "How's the correspondence backlog?",
      });
      assert.isTrue(status.handled);
      assert.strictEqual(status.tool, "item_detail");
      assert.strictEqual(
        status.speech,
        "Clear the correspondence backlog is queued, with Client Delivery Desk.",
      );

      const other = yield* tools.turn({
        callId: "call-0001",
        action: "utterance",
        text: "Write me a haiku about invoices",
      });
      assert.isTrue(other.handled);
      assert.include(other.speech, "open the Director");
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("refuses every step while the switch is off", () =>
    Effect.gen(function* () {
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      const error = yield* tools
        .turn({ callId: "call-0001", action: "utterance", text: "what's blocked" })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "disabled");
    }).pipe(Effect.provide(layer(false))),
  );
});

/** Stands in for a realtime voice session: each `say` is one finished utterance from the owner. */
const fakeCall = (callId: string) =>
  Effect.gen(function* () {
    const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
    yield* tools.turn({ callId, action: "start" });
    return {
      say: (text: string) => tools.turn({ callId, action: "utterance", text }),
      hangUp: (transcript: string) => tools.turn({ callId, action: "end", transcript }),
    };
  });

const changeSetup = Effect.gen(function* () {
  yield* TestClock.setTime(now);
  const agents = yield* AgentWorkspace.AgentWorkspace;
  yield* agents.save({ agent: agent("desk", "Client Delivery Desk"), expectedRevision: 0 });
  const store = yield* DirectorStore.DirectorStore;
  return store;
});

describe("VoiceDirectorTools changes", () => {
  it.effect("puts a job it can't start on screen at once, and never queues it by voice", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const call = yield* fakeCall("call-0002");
      const asked = yield* call.say("Have the client delivery desk chase the Kim album");
      assert.isFalse(asked.pending);
      assert.strictEqual(asked.tool, "needs_screen");
      assert.include(asked.speech, "local-only");
      assert.include(asked.speech, "I've put it there");
      assert.strictEqual(
        asked.screen?.detail,
        'I\'ll add "Chase the kim album" to the board for Client Delivery Desk.',
      );
      assert.strictEqual((yield* store.board).items.length, 0);

      yield* call.say("Director, confirm");
      assert.isEmpty((yield* store.board).items);

      // The same confirmation again finds nothing waiting and creates nothing.
      const again = yield* call.say("Director, confirm");
      assert.isTrue(again.handled);
      assert.strictEqual((yield* store.board).items.length, 0);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("a confirmation after a minute, a no, or a new request leaves the board alone", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const call = yield* fakeCall("call-0003");
      yield* call.say("pause everything");
      yield* TestClock.adjust("61 seconds");
      assert.strictEqual(
        (yield* call.say("Director, confirm")).speech,
        "That has timed out. Say the request again if you still want it.",
      );
      yield* call.say("pause everything");
      assert.strictEqual((yield* call.say("never mind")).speech, "Okay, I won't do that.");
      yield* call.say("pause everything");
      assert.strictEqual((yield* call.say("what's blocked?")).tool, "whats_blocked");
      assert.isTrue((yield* call.say("yes")).handled);
      assert.isFalse((yield* store.board).paused);

      yield* call.say("pause everything");
      assert.strictEqual(
        (yield* call.say("Director, confirm")).speech,
        "Done. The Director is paused.",
      );
      assert.isTrue((yield* store.board).paused);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("a computer command disarms the pending change, and is not taken from dictation", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const agents = yield* AgentWorkspace.AgentWorkspace;
      yield* agents.save({
        agent: agent("chief", "Director", "thread-chief"),
        expectedRevision: 0,
      });
      yield* store.command({ _tag: "board.update", directorAgentId: "chief" }, "owner");
      const { director, interject } = yield* VoiceDirectorTools.VoiceDirectorTools;
      const over = yield* fakeCall("call-over");
      yield* over.hangUp("");
      assert.isNull(yield* interject!("call-over", "open Notes"));
      // Not started here, so it is a call from before a restart, and the command is still taken.
      assert.isNotNull(yield* interject!("call-before", "open Notes"));
      const call = yield* fakeCall("call-command");
      assert.isTrue((yield* call.say("Pause the board")).pending);
      const command = yield* interject!("call-command", "open Notes");
      assert.strictEqual(command?.directorThreadId, "thread-chief");
      assert.isTrue(command?.take());
      yield* call.say("Yes, go ahead");
      assert.isFalse((yield* store.board).paused);
      yield* call.say("Start dictation");
      assert.isNull(yield* interject!("call-command", "open Notes"));
      // Who the Director is does not depend on what the call is doing.
      assert.deepEqual(yield* director!, {
        directorThreadId: ThreadId.make("thread-chief"),
        directorName: "Director",
      });
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("takes a computer command that is said again when the Director asked for that", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const agents = yield* AgentWorkspace.AgentWorkspace;
      yield* agents.save({
        agent: agent("chief", "Director", "thread-chief"),
        expectedRevision: 0,
      });
      yield* store.command({ _tag: "board.update", directorAgentId: "chief" }, "owner");
      const { interject, notePlayed, noteSaying } = yield* VoiceDirectorTools.VoiceDirectorTools;
      yield* fakeCall("call-again");
      for (const asked of [MAYBE_DONE, CUT_OFF_COMMAND]) {
        const now = yield* Clock.currentTimeMillis;
        yield* noteSaying!("call-again", asked);
        notePlayed!("call-again", now + 6_000, null);
        yield* TestClock.adjust("9 seconds");
        const heard = now + 8_500;
        for (const command of ["open Notes", "Director, open Notes", "undo that"])
          assert.isNotNull(
            yield* interject!("call-again", command, heard),
            `${command} after ${asked}`,
          );
        // "Want it" sounds the same, so nobody can tell while that may still be in the room.
        if (asked === MAYBE_DONE) {
          assert.isNull(yield* interject!("call-again", "undo that", now + 6_500));
          assert.isNull(yield* interject!("call-again", "undo that"));
        }
      }
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("says what it owes once, before the next answer it has, streamed or not", () =>
    Effect.gen(function* () {
      yield* changeSetup;
      const { owe } = yield* VoiceDirectorTools.VoiceDirectorTools;
      const sentence = "I don't know your voice yet.";
      // A call that is not open has nobody to tell.
      owe!("call-owed", sentence);
      const call = yield* fakeCall("call-owed");
      const plain = (yield* call.say("what's blocked?")).speech;
      assert.isNotEmpty(plain);
      owe!("call-owed", sentence);
      owe!("call-owed", sentence);
      assert.strictEqual((yield* call.say("what's blocked?")).speech, `${sentence} ${plain}`);
      owe!("call-owed", sentence);
      assert.strictEqual((yield* call.say("what's blocked?")).speech, plain);
      yield* call.hangUp("");
      const next = yield* fakeCall("call-owed-2");
      owe!("call-owed-2", sentence);
      assert.strictEqual((yield* next.say("what's blocked?")).speech, `${sentence} ${plain}`);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("an unrelated turn disarms the pending change before a later yes", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const call = yield* fakeCall("call-aside");
      for (const aside of ["Robin, are you ready for lunch?", "Why is the dog barking?"]) {
        assert.isTrue((yield* call.say("Pause the board")).pending);
        const reply = yield* call.say(aside);
        yield* call.say("Yes, go ahead");
        assert.isFalse((yield* store.board).paused, aside);
        assert.isFalse(reply.pending);
      }
      assert.isTrue((yield* call.say("Pause the board")).pending);
      yield* call.say("Director, confirm");
      assert.isTrue((yield* store.board).paused);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("a genuine clarification does not renew the original confirmation deadline", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const call = yield* fakeCall("call-deadline");
      yield* call.say("Pause the board");
      yield* TestClock.adjust("55 seconds");
      assert.isTrue((yield* call.say("What would that do?")).pending);
      yield* TestClock.adjust("6 seconds");
      yield* call.say("Director, confirm");
      assert.isFalse((yield* store.board).paused);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("stop cancels only a change waiting for a yes, never running work", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const created = yield* store.command(
        { _tag: "item.create", title: "Clear the correspondence backlog", spec: "" },
        "owner",
      );
      const call = yield* fakeCall("call-0004");
      const stop = yield* call.say("Stop");
      assert.strictEqual(
        stop.speech,
        "No change was waiting for confirmation. To stop running work, say cancel and its name.",
      );
      const cancel = yield* call.say("cancel the correspondence backlog");
      assert.isTrue(cancel.pending);
      assert.strictEqual(
        (yield* store.board).items.find((item) => item.id === created.itemId)!.state,
        "queued",
      );
      yield* call.say("Director, confirm");
      assert.strictEqual(
        (yield* store.board).items.find((item) => item.id === created.itemId)!.state,
        "cancelled",
      );
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("handles polite changes and board commands without unrestricted delegation", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const call = yield* fakeCall("call-polite");
      assert.strictEqual((yield* call.say("Can you email the client?")).tool, "needs_screen");
      assert.isTrue((yield* call.say("Could you pause the board?")).pending);
      yield* call.say("yes, cancel that");
      assert.isFalse((yield* store.board).paused);
      assert.isTrue((yield* call.say("Pause the board")).pending);
      yield* call.say("yes, only if it is free");
      assert.isFalse((yield* store.board).paused);
      assert.isTrue((yield* call.say("Pause the board")).pending);
      yield* call.say("Director, confirm");
      assert.isTrue((yield* store.board).paused);
      const resume = yield* call.say("Resume the board");
      assert.strictEqual(resume.tool, "needs_screen");
      assert.isFalse(resume.pending);
      assert.include(resume.speech, "local-only");
      yield* call.say("Director, confirm");
      assert.isTrue((yield* store.board).paused);
      const added = yield* call.say("Add a task to check logs to the board");
      assert.isFalse(added.pending);
      assert.equal(added.tool, "needs_screen");
      yield* call.say("Director, confirm");
      assert.isEmpty((yield* store.board).items);
      yield* store.command({ _tag: "item.create", title: "Check logs", spec: "" }, "owner");
      const detail = yield* call.say("Tell me about check logs");
      assert.strictEqual(detail.tool, "item_detail");
      assert.isNull(detail.screen);
      const pricing = yield* call.say("Tell me about the pricing page");
      assert.strictEqual(pricing.tool, "item_detail");
      assert.isNull(pricing.screen);
      const unknown = yield* call.say("Could you arrange something for tomorrow?");
      assert.isTrue(unknown.handled);
      assert.isFalse(unknown.pending);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("does not release paused agent work to unrestricted routing by voice", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      yield* store.command({ _tag: "lane.update", agentId: "desk", paused: true }, "owner");
      const call = yield* fakeCall("call-resume-lane");
      const result = yield* call.say("Resume the client delivery desk");
      assert.strictEqual(result.tool, "needs_screen");
      assert.include(result.speech, "local-only");
      assert.isFalse(result.pending);
      yield* call.say("Director, confirm");
      assert.isTrue((yield* store.board).lanes.find((lane) => lane.agentId === "desk")?.paused);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("uses the kernel hard-stop policy before offering a spoken confirmation", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const call = yield* fakeCall("call-policy");
      const asked = yield* call.say("Create a task to change approved wording");
      assert.strictEqual(asked.tool, "needs_screen");
      assert.isFalse(asked.pending);
      assert.include(asked.screen!.detail, "change approved client wording");
      yield* call.say("yes");
      assert.strictEqual((yield* store.board).items.length, 0);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("puts spending, client sends and hard stops on screen, and saves the call", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const call = yield* fakeCall("call-0005");
      const buy = yield* call.say("Buy another 2 terabytes of storage");
      assert.strictEqual(
        buy.speech,
        "Spending and billing I don't do by voice. I've put it on your screen.",
      );
      assert.deepStrictEqual(buy.screen, {
        title: "Finish this on screen",
        detail: "Buy another 2 terabytes of storage",
      });
      const send = yield* call.say("Send the gallery link to the client");
      assert.strictEqual(send.tool, "needs_screen");
      assert.isFalse(send.pending);
      assert.strictEqual((yield* store.board).items.length, 0);
      // A question about the same topic is still answered.
      assert.isFalse((yield* call.say("Did we send the gallery link?")).tool === "needs_screen");

      yield* call.say("what's blocked");
      yield* call.hangUp("User: what's blocked\nVoice: Nothing is blocked, and nothing needs you.");
      const page = yield* store.eventsPage({ kindPrefix: "voice." });
      assert.deepStrictEqual(
        page.events.map((event) => event.kind),
        ["voice.call", "voice.needs_screen", "voice.needs_screen"],
      );
      const record = page.events[0]!;
      assert.strictEqual(record.actor, "voice");
      assert.include(record.summary, "Voice call, about 1 minute. 1 board question.");
      assert.include(record.summary, 'Put on screen: "Buy another 2 terabytes of storage"');
      assert.include(record.detail, "Voice: Nothing is blocked");

      // After hanging up, the call can change nothing.
      assert.strictEqual(
        (yield* call.say("pause everything")).speech,
        "I lost track of this call. Please hang up and call again.",
      );
    }).pipe(Effect.provide(layer(true))),
  );
});

const fakeApprovalsLayer = (approvals: ReadonlyArray<AgentApproval>) =>
  Layer.succeed(AgentApprovals.AgentApprovals, {
    list: Effect.succeed({ approvals }),
    decide: () => Effect.void,
    pendingCount: Effect.succeed(approvals.length),
  } as unknown as AgentApprovals.AgentApprovals["Service"]);

const layerWithExtras = (
  approvals: ReadonlyArray<AgentApproval>,
  llm?: VoiceDirectorLlm.VoiceDirectorLlm["Service"],
) => {
  const llmLayer = Layer.succeed(
    VoiceDirectorLlm.VoiceDirectorLlm,
    llm ?? { respond: () => Effect.succeed(null) },
  );
  return VoiceDirectorTools.layer.pipe(
    Layer.provideMerge(fakeApprovalsLayer(approvals)),
    Layer.provideMerge(llmLayer),
    Layer.provideMerge(DirectorStore.layer),
    Layer.provideMerge(AgentWorkspace.layer),
    Layer.provideMerge(
      ServerSettingsService.layerTest({ director2: { voiceDirectorCall: true, enabled: true } }),
    ),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
  );
};

describe("VoiceDirectorTools confirmation context", () => {
  it.effect(
    "requires fresh directed consent and excludes asides from inference and the call event",
    () =>
      Effect.gen(function* () {
        const seen: string[] = [];
        const llm: VoiceDirectorLlm.VoiceDirectorLlm["Service"] = {
          respond: (input) => {
            seen.push(input.utterance, ...input.history.map((entry) => entry.text));
            return Effect.succeed({ kind: "answer", speech: "Ready.", clarifiesPending: true });
          },
        };
        yield* Effect.gen(function* () {
          const store = yield* changeSetup;
          const call = yield* fakeCall("listener-gate");
          for (const aside of [
            "Yes",
            "Yes, go ahead",
            "Sure",
            "Do it",
            "Yes, go ahead, Robin",
            "Why?",
            "Robin, can you move Green to the top?",
            "Sam pause the board",
            "Pause the board, Robin",
            "Why is the dog barking?",
            "Thanks for lunch",
            "I told Robin to pause the board",
            "Director, confirm only if it's free",
            "Director, confirm?",
            "Director, sure",
          ]) {
            const proposal = yield* call.say("Pause the board");
            assert.isTrue(proposal.pending);
            assert.include(proposal.suggestions ?? [], "Director, Confirm");
            const ignored = yield* call.say(aside);
            assert.isTrue(ignored.handled, aside);
            assert.isFalse(ignored.pending, aside);
            assert.equal(ignored.speech, "", aside);
            assert.isUndefined(ignored.actions, aside);
            assert.deepEqual(ignored.suggestions, [], aside);
            assert.equal((yield* call.say("Director, confirm")).speech, "", aside);
            assert.isFalse((yield* store.board).paused, aside);
          }
          assert.equal((yield* call.say("Director, where were we?")).tool, "call_recap");
          assert.isEmpty(seen);
          yield* call.say("Robin, open the private review");
          yield* call.say("Director, explain our workflow");
          assert.include(seen, "explain our workflow");
          assert.notInclude(seen.join(" "), "Robin");
          yield* call.hangUp("User: Robin, private aside");
          const events = yield* store.eventsPage({ kindPrefix: "voice." });
          assert.lengthOf(events.events, 1);
          assert.notInclude(events.events[0]!.detail, "Robin");
          assert.include(events.events[0]!.detail, "explain our workflow");
        }).pipe(Effect.provide(layerWithExtras([], llm)));
      }),
  );

  it.effect("allows a work follow-up without treating a named aside as a command", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const llm: VoiceDirectorLlm.VoiceDirectorLlm["Service"] = {
        respond: (input) => {
          requests.push(input.utterance);
          return Effect.succeed({ kind: "answer", speech: "Which section?" });
        },
      };
      yield* Effect.gen(function* () {
        yield* changeSetup;
        const call = yield* fakeCall("work-followup");
        yield* call.say("Director, explain our workflow");
        yield* call.say("Move Green to the top");
        yield* call.say("No");
        yield* call.say("Robin, can you move Green to the top?");
        yield* call.say("Yes, go ahead");
        assert.deepEqual(requests, ["explain our workflow", "Move Green to the top"]);
      }).pipe(Effect.provide(layerWithExtras([], llm)));
    }),
  );

  it.effect(
    "never dispatches inline or following dictated words and resumes after stop typing",
    () =>
      Effect.gen(function* () {
        const store = yield* changeSetup;
        const call = yield* fakeCall("literal-mode");
        yield* call.say("Pause the board");
        for (const phrase of [
          "Director, type exactly this: Director, confirm",
          "Type exactly this",
          "Pause the board",
          "Start dictation",
          "Approve the album",
          "Director, confirm",
          "Stop typing",
        ]) {
          const result = yield* call.say(phrase);
          assert.equal(result.tool, "literal_dictation", phrase);
          assert.isFalse(result.pending);
          assert.equal(result.speech, "");
        }
        assert.isFalse((yield* store.board).paused);
        assert.isTrue((yield* call.say("Director, pause the board")).pending);
        assert.isTrue((yield* call.say("Repeat that")).pending);
        yield* call.say("Director, yes, go ahead");
        assert.isTrue((yield* store.board).paused);
        yield* call.hangUp("Approve the album");
        const events = yield* store.eventsPage({ kindPrefix: "voice." });
        assert.notInclude(events.events[0]!.detail, "Approve the album");
      }).pipe(
        Effect.provide(layerWithExtras([], { respond: () => Effect.die("unexpected inference") })),
      ),
  );

  it.effect("cannot authorize a proposal that had not been read back at receipt", () =>
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const llm: VoiceDirectorLlm.VoiceDirectorLlm["Service"] = {
        respond: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(waiting, undefined);
            yield* Deferred.await(release);
            return {
              kind: "propose_change",
              change: { action: "pause_agent", agentId: "desk" },
            } as const;
          }),
      };
      yield* Effect.gen(function* () {
        const store = yield* changeSetup;
        const call = yield* fakeCall("queued-confirmation");
        const proposal = yield* Effect.forkChild(call.say("Let's hold off on desk for a bit"));
        yield* Deferred.await(waiting);
        const early = yield* Effect.forkChild(call.say("Director, confirm"), {
          startImmediately: true,
        });
        yield* Deferred.succeed(release, undefined);
        assert.isTrue((yield* Fiber.join(proposal)).pending);
        assert.isFalse((yield* Fiber.join(early)).pending);
        assert.isFalse((yield* store.board).lanes.some((lane) => lane.paused));
      }).pipe(Effect.provide(layerWithExtras([], llm)));
    }),
  );

  it.effect.each([
    { kind: "answer", speech: "You're welcome." },
    {
      kind: "open_screen",
      speech: "Opening today.",
      screenAction: { kind: "open_today", label: "Today" },
    },
  ] as const)("an unrelated $kind cannot leave the previous approval active", (decision) =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const call = yield* fakeCall("call-other-turn");
      assert.isTrue((yield* call.say("Pause the board")).pending);
      const other = yield* call.say("Director, explain the new workflow");
      yield* call.say("Yes");
      assert.isFalse((yield* store.board).paused);
      assert.isFalse(other.pending);
      assert.notInclude(other.speech, "say yes");
    }).pipe(Effect.provide(layerWithExtras([], { respond: () => Effect.succeed(decision) }))),
  );
});

describe("VoiceDirectorLlm parsing and context", () => {
  it("accepts only an explicit boolean to mark a clarification", () => {
    const parse = (clarifiesPending: unknown) =>
      VoiceDirectorLlm.parseVoiceDirectorLlmOutput(
        JSON.stringify({ kind: "answer", speech: "It pauses the board.", clarifiesPending }),
      );
    assert.deepStrictEqual(parse(true), {
      kind: "answer",
      speech: "It pauses the board.",
      clarifiesPending: true,
    });
    assert.deepStrictEqual(parse("true"), { kind: "answer", speech: "It pauses the board." });
  });
  it("parses conversational answers and proposed changes while sanitizing markdown and UUIDs", () => {
    const answer = VoiceDirectorLlm.parseVoiceDirectorLlmOutput(
      JSON.stringify({
        kind: "answer",
        speech: "**Album proofs** (11111111-2222-3333-4444-555555555555) is waiting for you.",
        referencedItemId: "item-1",
      }),
    );
    assert.deepStrictEqual(answer, {
      kind: "answer",
      speech: "Album proofs () is waiting for you.",
      referencedItemId: "item-1",
    });

    const change = VoiceDirectorLlm.parseVoiceDirectorLlmOutput(
      JSON.stringify({
        kind: "propose_change",
        change: { action: "pause_agent", agentId: "desk" },
        referencedAgentId: "desk",
      }),
    );
    assert.deepStrictEqual(change, {
      kind: "propose_change",
      change: { action: "pause_agent", agentId: "desk" },
      referencedAgentId: "desk",
    });

    assert.isNull(VoiceDirectorLlm.parseVoiceDirectorLlmOutput("not valid json"));
  });

  it("builds a compact board and approval context for the voice LLM", () => {
    const ctx = VoiceDirectorLlm.buildVoiceDirectorContext({
      utterance: "Why is pricing held?",
      board: sample,
      agents: [{ id: "desk", name: "Client Delivery Desk" }],
      approvals: [],
      history: [{ role: "user", text: "What is blocked?" }],
      lastReferencedItemId: "item-3" as DirectorItem["id"],
      lastReferencedAgentId: "desk",
      pendingReadBack: null,
      now,
    });
    const serialized = JSON.stringify(ctx);
    assert.include(serialized, "Refresh the pricing page");
    assert.include(serialized, "Client Delivery Desk");
    assert.strictEqual(ctx.conversation.lastReferencedItemId, "item-3");
  });
});

describe("VoiceDirectorTools Wave 4: spoken approvals, clarifications, and hybrid LLM", () => {
  const spendApproval: AgentApproval = {
    _tag: "spend",
    id: "spend-1",
    agentId: "desk",
    agentLabel: "Client Delivery Desk",
    threadId: ThreadId.make("thread-spend-1"),
    threadTitle: "Cloud Storage Renewal",
    amount: "49",
    currency: "USD",
    payee: "Backblaze",
    purpose: "Extra 2TB backup space",
    link: null,
    createdAt: time,
    expiresAt: time,
  };

  it.effect(
    "matches targeted approvals before checking safety so unrelated unsafe or spend approvals never block safe ones",
    () =>
      Effect.gen(function* () {
        const store = yield* changeSetup;
        const safeCreated = yield* store.command(
          { _tag: "item.create", title: "Check the album proofs", spec: "Verify proofs" },
          "owner",
        );
        yield* store.escalate({
          itemId: safeCreated.itemId!,
          question: "Do the album proofs look good?",
          kind: "confirm_done",
          actor: "director",
        });
        const unsafeCreated = yield* store.command(
          { _tag: "item.create", title: "Wipe staging directory", spec: "Clean disk" },
          "owner",
        );
        yield* store.escalate({
          itemId: unsafeCreated.itemId!,
          question: "Run rm -rf /srv/staging?",
          kind: "allow",
          actor: "director",
        });

        const call = yield* fakeCall("call-targeted-approvals");

        // Listing approvals includes both board items and real AgentApprovals.
        const listed = yield* call.say("What approvals are pending?");
        assert.strictEqual(listed.tool, "spoken_approvals_list");
        assert.include(listed.speech, "Check the album proofs");
        assert.include(listed.speech, "Cloud Storage Renewal");

        // Approving the SAFE board item succeeds despite the unsafe item & spend approval also pending.
        const safeAsk = yield* call.say("Approve the album proofs");
        assert.isTrue(safeAsk.pending);
        assert.include(safeAsk.speech, "Check the album proofs");
        assert.include(safeAsk.speech, 'Say "Director, confirm" or say no to cancel.');

        // Asking a clarifying question preserves pending confirmation.
        const clarify = yield* call.say("Which one?");
        assert.isTrue(clarify.pending);
        assert.strictEqual(clarify.tool, "confirm_clarify");
        assert.include(clarify.speech, "Check the album proofs");

        // Directed consent still confirms after clarification.
        const confirmed = yield* call.say("Director, confirm");
        assert.isFalse(confirmed.pending);
        assert.strictEqual(
          (yield* store.board).items.find((entry) => entry.id === safeCreated.itemId)!.state,
          "done",
        );

        // Approving the spend AgentApproval strictly routes to screen.
        const spendAsk = yield* call.say("Approve Cloud Storage Renewal");
        assert.strictEqual(spendAsk.tool, "needs_screen");
        assert.isFalse(spendAsk.pending);
        assert.include(spendAsk.screen!.detail, "Backblaze");

        // Approving the unsafe board item also strictly routes to screen.
        const unsafeAsk = yield* call.say("Approve wipe staging directory");
        assert.strictEqual(unsafeAsk.tool, "needs_screen");
        assert.isFalse(unsafeAsk.pending);
      }).pipe(Effect.provide(layerWithExtras([spendApproval]))),
  );

  it.effect(
    "supports natural pronoun approvals, declines, and fast-path agent_workload / recent_events",
    () =>
      Effect.gen(function* () {
        const store = yield* changeSetup;
        const created = yield* store.command(
          {
            _tag: "item.create",
            title: "Check the invoice draft",
            spec: "Review draft",
            laneAgentId: "desk",
          },
          "owner",
        );
        yield* store.escalate({
          itemId: created.itemId!,
          question: "Is the invoice draft ready?",
          kind: "confirm_done",
          actor: "director",
        });

        const call = yield* fakeCall("call-pronoun-and-fastpath");

        // Fast-path agent_workload and recent_events.
        const workload = yield* call.say("What is Client Delivery Desk working on?");
        assert.strictEqual(workload.tool, "agent_workload");
        assert.include(workload.speech, "Client Delivery Desk");

        const recent = yield* call.say("What happened recently?");
        assert.strictEqual(recent.tool, "recent_events");
        assert.include(recent.speech, "Most recent activity:");

        // Pronoun decline after referencing the item via whats_blocked.
        const blocked = yield* call.say("What's blocked?");
        assert.strictEqual(blocked.tool, "whats_blocked");
        const declineAsk = yield* call.say("Decline it");
        assert.isTrue(declineAsk.pending);
        assert.include(declineAsk.speech.toLowerCase(), "decline");
        yield* call.say("Director, confirm");
        assert.strictEqual(
          (yield* store.board).items.find((entry) => entry.id === created.itemId)!.state,
          "cancelled",
        );
      }).pipe(Effect.provide(layer(true))),
  );

  it.effect(
    "uses hybrid VoiceDirectorLlm fallback for conversational Q&A while routing LLM-proposed changes through safety gates and confirmation",
    () => {
      let warmCalls = 0;
      const callsReceived: Array<VoiceDirectorLlm.VoiceDirectorLlmInput> = [];
      const mockLlm: VoiceDirectorLlm.VoiceDirectorLlm["Service"] = {
        warm: () =>
          Effect.sync(() => {
            warmCalls++;
            return true;
          }),
        respond: (input) => {
          callsReceived.push(input);
          if (/why|how come/i.test(input.utterance)) {
            return Effect.succeed({
              kind: "answer",
              speech: "Client Delivery Desk is free right now and ready for new work.",
              clarifiesPending: input.pendingReadBack !== null,
              referencedAgentId: "desk",
            });
          }
          if (/hold off/i.test(input.utterance)) {
            return Effect.succeed({
              kind: "propose_change",
              change: { action: "pause_agent", agentId: "desk" },
              referencedAgentId: "desk",
            });
          }
          if (/backblaze/i.test(input.utterance)) {
            return Effect.succeed({
              kind: "propose_change",
              change: { action: "approve_item", itemId: "spend-1" },
            });
          }
          return Effect.succeed(null);
        },
      };

      return Effect.gen(function* () {
        const store = yield* changeSetup;
        const call = yield* fakeCall("call-hybrid-llm");
        yield* Effect.yieldNow;
        assert.isAtLeast(warmCalls, 1);

        // Open-ended conversational question routes to LLM with board context.
        const answer = yield* call.say("Why is nobody running anything?");
        assert.strictEqual(answer.tool, "conversational_answer");
        assert.include(answer.speech, "Client Delivery Desk is free");
        assert.strictEqual(callsReceived.length, 1);

        // LLM-proposed change MUST go through read-back + directed confirmation.
        const proposed = yield* call.say("Let's hold off on desk for a bit");
        assert.isTrue(proposed.pending);
        assert.strictEqual(proposed.tool, "pause_agent");
        assert.include(proposed.speech, "pause Client Delivery Desk");
        assert.strictEqual(
          (yield* store.board).lanes.find((lane) => lane.agentId === "desk")?.paused ?? false,
          false,
        );

        // Conversational clarifying question via LLM while pending preserves call.pending.
        const duringPending = yield* call.say("Wait, how come desk is idle?");
        assert.isTrue(duringPending.pending);
        assert.include(duringPending.speech, proposed.speech);

        // Directed confirmation confirms and executes the lane pause.
        yield* call.say("Director, confirm");
        assert.isTrue(
          (yield* store.board).lanes.find((lane) => lane.agentId === "desk")?.paused ?? false,
        );

        // LLM attempting to propose approval of a spend AgentApproval is strictly blocked to screen.
        const unsafeLlm = yield* call.say("Go ahead and handle backblaze");
        assert.strictEqual(unsafeLlm.tool, "needs_screen");
        assert.isFalse(unsafeLlm.pending);
      }).pipe(Effect.provide(layerWithExtras([spendApproval], mockLlm)));
    },
  );
});

const addDecision = (
  title: string,
  kind: "confirm_done" | "run_again" | "allow" = "confirm_done",
  priority: "normal" | "urgent" = "normal",
  question = "Are the proofs ready?",
) =>
  Effect.gen(function* () {
    const store = yield* DirectorStore.DirectorStore;
    const { itemId } = yield* store.command(
      { _tag: "item.create", title, spec: "Review proofs", priority },
      "owner",
    );
    yield* store.escalate({ itemId: itemId!, question, kind, actor: "director" });
    return itemId!;
  });

describe("Director live decision follow-ups", () => {
  it.effect("loads projects only for model turns and drops an invalid model reference", () => {
    let reads = 0;
    const projects = Layer.mock(ProjectService.ProjectService)({
      listShells: () =>
        Effect.sync(() => {
          reads++;
          return [];
        }),
    });
    const services = layerWithExtras([], {
      respond: (input) =>
        Effect.succeed({
          kind: "answer",
          speech: "That's the album.",
          referencedItemId: input.utterance.includes("missing")
            ? "gone"
            : input.board.items.find((item) => item.title === "Album")!.id,
        }),
    }).pipe(Layer.provide(projects));
    return Effect.gen(function* () {
      yield* changeSetup;
      const album = yield* addDecision("Album");
      const cover = yield* addDecision("Cover", "confirm_done", "urgent");
      const call = yield* fakeCall("model-focus");
      assert.equal((yield* call.say("Show me that one")).actions?.[0]?.itemId, cover);
      assert.equal(reads, 0);
      yield* call.say("Which review did Kim mention?");
      assert.equal((yield* call.say("Show me that one")).actions?.[0]?.itemId, album);
      assert.equal(reads, 1);
      yield* call.say("Which review is missing?");
      assert.equal((yield* call.say("Show me that one")).tool, "clarify_focus");
      assert.equal(reads, 2);
    }).pipe(Effect.provide(services));
  });

  it.effect(
    "keeps the spoken order through an interruption, a new urgent arrival and a cancelled confirmation",
    () =>
      Effect.gen(function* () {
        const store = yield* changeSetup;
        const second = yield* addDecision("Album review");
        const first = yield* addDecision("Cover review", "confirm_done", "urgent");
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        const callId = "live-order";
        const start = yield* tools.turn({ callId, action: "start" });
        const say = (text: string) => tools.turn({ callId, action: "utterance", text });
        assert.include(start.speech, "Cover review");
        assert.include(start.speech, "Are the proofs ready?");
        assert.equal((yield* say("Show me that one")).actions?.[0]?.itemId, first);
        assert.isTrue((yield* say("Approve it")).pending);
        yield* TestClock.adjust(1000);
        yield* addDecision("New review", "confirm_done", "urgent");
        const next = yield* say("What about the next one?");
        assert.equal(next.actions?.[0]?.itemId, second);
        assert.isFalse(next.actions?.[0]?.autoOpen);
        assert.isFalse(next.pending);
        assert.equal((yield* say("Show me that one")).actions?.[0]?.itemId, second);
        assert.include((yield* say("Approve it")).speech, "Album review");
        yield* say("Never mind");
        yield* say("Yes");
        assert.isTrue((yield* store.board).items.every((item) => item.state === "needs_owner"));
      }).pipe(
        Effect.provide(layerWithExtras([], { respond: () => Effect.die("unexpected model turn") })),
      ),
  );

  it.effect(
    "surfaces the first live decision on return and reads recorded advice without acting on it",
    () =>
      Effect.gen(function* () {
        const store = yield* changeSetup;
        const callId = "new-decision";
        const call = yield* fakeCall(callId);
        const { itemId } = yield* store.command(
          { _tag: "item.create", title: "Review album", spec: "Check layout" },
          "owner",
        );
        yield* store.escalate({
          itemId: itemId!,
          kind: "run_again",
          actor: "director",
          question: "Run the layout again?",
          recommendation: "Use a wider margin.",
          checkedSummary: "The last page is cropped.",
        });
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        const returned = yield* tools.turn({ callId, action: "check_in" });
        assert.include(returned.speech, "Review album");
        const advice = yield* call.say("What do you recommend for that one?");
        assert.include(advice.speech, "Use a wider margin.");
        assert.include(advice.speech, "The last page is cropped.");
        assert.isFalse(advice.pending);
        assert.isFalse((yield* call.say("Go ahead")).pending);
        assert.equal((yield* store.board).items[0]?.state, "needs_owner");
      }).pipe(
        Effect.provide(layerWithExtras([], { respond: () => Effect.die("unexpected model turn") })),
      ),
  );

  it.effect("won't substitute the sole remaining decision or confirm a changed item", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const first = yield* addDecision("First review", "confirm_done", "urgent");
      const second = yield* addDecision("Album review");
      const call = yield* fakeCall("stale-choice");
      yield* store.command({ _tag: "item.answer", itemId: first, decision: "cancel" }, "owner");
      assert.isFalse((yield* call.say("Approve it")).pending);
      assert.isFalse((yield* call.say("Decline that one")).pending);
      assert.isFalse((yield* call.say("Retry that one")).pending);
      assert.equal((yield* call.say("Show me that one")).tool, "clarify_focus");
      assert.isTrue((yield* call.say("Approve album review")).pending);
      yield* store.command(
        { _tag: "item.reassign", itemId: second, laneAgentId: "desk" },
        "director",
      );
      const result = yield* call.say("Director, confirm");
      assert.isFalse(result.pending);
      assert.include(result.speech, "changed");
      assert.equal(
        (yield* store.board).items.find((item) => item.id === second)?.state,
        "needs_owner",
      );
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect(
    "reassigns the same decision to a named agent only on confirmation and requires a separate retry",
    () =>
      Effect.gen(function* () {
        const store = yield* changeSetup;
        const id = yield* addDecision("Review contact sheet", "run_again");
        const call = yield* fakeCall("live-assignment");
        assert.isFalse((yield* call.say("Assign that to an unknown agent")).pending);
        const proposal = yield* call.say("Have Client Delivery Desk handle that one");
        assert.isTrue(proposal.pending);
        assert.include(proposal.speech, "Client Delivery Desk");
        assert.include(proposal.speech, "Review contact sheet");
        yield* call.say("Cancel that one");
        yield* call.say("Yes");
        assert.isNull((yield* store.board).items[0]?.laneAgentId);
        assert.isTrue((yield* call.say("Assign that to Client Delivery Desk")).pending);
        yield* call.say("Director, confirm");
        const items = (yield* store.board).items;
        assert.lengthOf(items, 1);
        assert.equal(items[0]?.id, id);
        assert.equal(items[0]?.laneAgentId, "desk");
        assert.equal(items[0]?.state, "needs_owner");
        assert.include(
          (yield* call.say("Who's handling that one?")).speech,
          "Client Delivery Desk",
        );
        const retry = yield* call.say("Run that one again");
        assert.isFalse(retry.pending);
        assert.equal(retry.tool, "needs_screen");
        assert.include(retry.screen?.detail ?? "", "Review contact sheet");
        yield* call.say("Director, confirm");
        assert.equal((yield* store.board).items[0]?.state, "needs_owner");
      }).pipe(Effect.provide(layer(true))),
  );

  it.effect("never treats an open offer, a retry or an assignment as hard-stop permission", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const id = yield* addDecision(
        "Gallery review",
        "allow",
        "urgent",
        "May I send the gallery link to the client?",
      );
      const call = yield* fakeCall("live-hard-stop");
      const opened = yield* call.say("go ahead");
      assert.equal(opened.tool, "open_screen_action");
      assert.equal(opened.actions?.[0]?.itemId, id);
      for (const text of [
        "Approve this",
        "Send it",
        "Retry it",
        "You handle it",
        "Assign that to Client Delivery Desk",
      ]) {
        const reply = yield* call.say(text);
        assert.equal(reply.tool, "needs_screen", text);
        assert.isFalse(reply.pending);
        yield* call.say("Yes");
      }
      assert.equal((yield* store.board).items[0]?.state, "needs_owner");
      assert.isNull((yield* store.board).items[0]?.laneAgentId);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("keeps the next decision reachable after confirming the current one", () =>
    Effect.gen(function* () {
      yield* changeSetup;
      const next = yield* addDecision("Second review");
      yield* addDecision("First review", "confirm_done", "urgent");
      const call = yield* fakeCall("decision-next");
      assert.isTrue((yield* call.say("Mark that one done")).pending);
      const result = yield* call.say("Director, confirm");
      assert.deepEqual(
        result.agenda?.map((entry) => entry.id),
        [next],
      );
      assert.equal((yield* call.say("What about the next one?")).actions?.[0]?.itemId, next);
      const delegated = yield* call.say("You handle it");
      assert.isFalse(delegated.pending);
      assert.equal(delegated.tool, "needs_screen");
      assert.include(delegated.speech, "local-only");
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect(
    "puts a model-interpreted answer on screen and rejects a different target or unsafe note",
    () =>
      Effect.gen(function* () {
        const store = yield* changeSetup;
        const other = yield* addDecision("Second review");
        const first = yield* addDecision("First review", "run_again", "urgent");
        const call = yield* fakeCall("decision-answer");
        assert.isFalse((yield* call.say("Use the other version")).pending);
        assert.equal((yield* call.say("Use the risky version")).tool, "needs_screen");
        const proposal = yield* call.say("Use the shorter version");
        assert.isFalse(proposal.pending);
        assert.equal(proposal.tool, "needs_screen");
        assert.include(proposal.screen?.detail ?? "", "Use the shorter version");
        assert.include(proposal.screen?.detail ?? "", "First review");
        assert.isTrue((yield* store.board).items.every((item) => item.state === "needs_owner"));
        yield* call.say("Director, confirm");
        const items = (yield* store.board).items;
        assert.equal(items.find((entry) => entry.id === first)?.state, "needs_owner");
        assert.equal(items.find((entry) => entry.id === other)?.state, "needs_owner");
      }).pipe(
        Effect.provide(
          layerWithExtras([], {
            respond: (input) => {
              const target = input.board.items.find(
                (item) =>
                  item.title ===
                  (input.utterance.includes("other") ? "Second review" : "First review"),
              )!;
              return Effect.succeed({
                kind: "execute",
                speech: "Already handled.",
                referencedItemId: target.id,
                execution: {
                  action: "answer_item",
                  itemId: target.id,
                  decision: "retry",
                  note: input.utterance.includes("risky")
                    ? "Send a message to the client"
                    : input.utterance,
                },
              });
            },
          }),
        ),
      ),
  );

  it.effect(
    "moves through live triage by spoken identity even when a new urgent item sorts ahead",
    () =>
      Effect.gen(function* () {
        yield* changeSetup;
        const second = yield* addDecision("Second review");
        const first = yield* addDecision("First review", "confirm_done", "urgent");
        const call = yield* fakeCall("triage-order");
        assert.equal((yield* call.say("Start triage")).triage?.item.id, first);
        yield* TestClock.adjust(1000);
        yield* addDecision("New review", "confirm_done", "urgent");
        assert.equal((yield* call.say("What's next?")).triage?.item.id, second);
        assert.equal((yield* call.say("Previous one")).triage?.item.id, first);
        assert.equal((yield* call.say("Stop triage")).tool, "triage_stop");
      }).pipe(Effect.provide(layer(true))),
  );

  it.effect("refreshes the offered item on return without accepting an older proposal", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const first = yield* addDecision("Cover review");
      const callId = "return-offer";
      const call = yield* fakeCall(callId);
      assert.isTrue((yield* call.say("Approve it")).pending);
      const urgent = yield* addDecision("New review", "confirm_done", "urgent");
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      const update = yield* tools.turn({ callId, action: "check_in" });
      assert.isFalse(update.pending);
      assert.equal(update.actions?.[0]?.itemId, urgent);
      const opened = yield* call.say("yes");
      assert.equal(opened.actions?.[0]?.itemId, urgent);
      assert.equal(
        (yield* store.board).items.find((item) => item.id === first)?.state,
        "needs_owner",
      );
      assert.include((yield* call.say("Approve it")).speech, "New review");
    }).pipe(Effect.provide(layer(true))),
  );
});

describe("VoiceDirectorTools conversational briefing and screen driving", () => {
  it.effect(
    "opens, refreshes and ends an independent call during slow inference but orders the original hangup",
    () =>
      Effect.gen(function* () {
        const waiting = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const llm = {
          respond: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(waiting, undefined);
              yield* Deferred.await(release);
              return { kind: "answer", speech: "I have a suggestion." } as const;
            }),
        };
        yield* Effect.gen(function* () {
          const first = yield* fakeCall("call-inference");
          const reply = yield* Effect.forkChild(
            first.say("How could we make our workflow faster?"),
          );
          yield* Deferred.await(waiting);
          const sameCallEnd = yield* Effect.forkChild(first.hangUp(""));
          const other = yield* fakeCall("call-separate");
          const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
          assert.isTrue(
            (yield* tools.turn({ callId: "call-separate", action: "check_in" })).handled,
          );
          assert.isTrue((yield* other.hangUp("")).handled);
          assert.isUndefined(sameCallEnd.pollUnsafe());
          yield* Deferred.succeed(release, undefined);
          assert.equal((yield* Fiber.join(reply)).speech, "I have a suggestion.");
          assert.isTrue((yield* Fiber.join(sameCallEnd)).handled);
        }).pipe(Effect.provide(layerWithExtras([], llm)));
      }),
  );
  it.effect(
    "keeps named choices through comparison, a new urgent item and going back without approving",
    () =>
      Effect.gen(function* () {
        const store = yield* changeSetup;
        const add = (title: string, priority: "urgent" | "normal") =>
          Effect.gen(function* () {
            yield* store.command(
              { _tag: "item.create", title, spec: "Review gallery", priority },
              "director",
            );
            const item = (yield* store.board).items.find((i) => i.title === title)!;
            yield* store.escalate({
              itemId: item.id,
              question: "Which images should we include?",
              kind: "allow",
              actor: "director",
            });
            return item.id;
          });
        const left = yield* add("Gallery for Sam", "normal");
        const right = yield* add("Gallery for Kim", "normal");
        const call = yield* fakeCall("show-the-right-one");
        const opened = yield* call.say("Yes");
        assert.equal(opened.tool, "open_screen_action");
        assert.equal(opened.actions![0]!.itemId, opened.agenda![0]!.id);
        assert.equal((yield* call.say("Show me what's running")).tool, "board_status");
        const ask = yield* call.say("Show me the gallery");
        assert.equal(ask.tool, "clarify_focus");
        assert.isFalse(ask.actions!.some((action) => action.autoOpen));
        const compare = yield* call.say("Compare those");
        assert.equal(compare.actions!.length, 2);
        yield* add("New escalation", "urgent");
        const target = yield* call.say("Open the second one");
        assert.equal(target.actions![0]!.itemId, compare.actions![1]!.itemId);
        const detail = yield* call.say("Tell me about Sam");
        assert.include(detail.speech, "Which images");
        assert.equal(detail.actions![0]!.itemId, left);
        assert.equal((yield* call.say("Open Kim")).actions![0]!.itemId, right);
        assert.equal((yield* call.say("Go back")).actions![0]!.itemId, left);
        assert.isEmpty((yield* call.say("Open an unrelated file")).actions);
        assert.isTrue((yield* store.board).items.every((i) => i.state === "needs_owner"));
      }).pipe(Effect.provide(layer(true))),
  );
  it.effect(
    "returns a proactive opening briefing, live agenda, and opens provider sign-in / visuals on screen",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        const store = yield* DirectorStore.DirectorStore;
        yield* store.command(
          {
            _tag: "item.create",
            title: "Model provider codex is signed out",
            spec: "Reconnect Codex so platform engineering can resume.",
            priority: "urgent",
          },
          "director",
        );
        const seededBoard = yield* store.board;
        const codexItem = seededBoard.items.find((entry) => entry.title.includes("codex"))!;
        yield* store.escalate({
          itemId: codexItem.id,
          question: "Codex needs a fresh sign-in in Provider Accounts.",
          kind: "allow",
          actor: "director",
        });

        const started = yield* tools.turn({ callId: "call-stage-1", action: "start" });
        assert.isTrue(started.handled);
        assert.include(started.speech.toLowerCase(), "codex");
        assert.isDefined(started.agenda);
        assert.isAtLeast(started.agenda!.length, 1);
        assert.equal(started.agenda![0]!.kind, "sign_in");
        assert.equal(started.agenda![0]!.action.kind, "open_provider_auth");
        assert.equal(started.agenda![0]!.action.providerId, "codex");

        const opened = yield* tools.turn({
          callId: "call-stage-1",
          action: "utterance",
          text: "Open the Codex sign-in",
        });
        assert.isTrue(opened.handled);
        assert.equal(opened.tool, "open_screen_action");
        assert.isDefined(opened.actions);
        assert.equal(opened.actions![0]!.kind, "open_provider_auth");
        assert.equal(opened.actions![0]!.providerId, "codex");
        assert.isTrue(opened.actions![0]!.autoOpen);

        const walkthrough = yield* tools.turn({
          callId: "call-stage-1",
          action: "utterance",
          text: "Walk me through what's open",
        });
        assert.isTrue(walkthrough.handled);
        assert.equal(walkthrough.tool, "screen_walkthrough");
        assert.isAtLeast(walkthrough.actions?.length ?? 0, 1);
        assert.isDefined(walkthrough.triage);
        assert.equal(walkthrough.triage?.index, 1);
        assert.isAtLeast(walkthrough.suggestions?.length ?? 0, 2);

        const nextStep = yield* tools.turn({
          callId: "call-stage-1",
          action: "utterance",
          text: "Next item",
        });
        assert.isTrue(nextStep.handled);
        assert.isDefined(nextStep.suggestions);

        const stopped = yield* tools.turn({
          callId: "call-stage-1",
          action: "utterance",
          text: "Finish triage",
        });
        assert.isTrue(stopped.handled);
        assert.equal(stopped.triage, null);

        const quietCheckIn = yield* tools.turn({
          callId: "call-stage-1",
          action: "check_in",
        });
        assert.isTrue(quietCheckIn.handled);
        assert.equal(quietCheckIn.speech, "");
        assert.isAtLeast(quietCheckIn.suggestions?.length ?? 0, 2);
      }).pipe(Effect.provide(layer(true))),
  );
});

describe("VoiceDirectorTools conversational chatbot regressions", () => {
  it.effect(
    "opens the offered sign-in locally and routes model-switch questions and pleasantries to the conversational LLM",
    () => {
      const seenUtterances: Array<string> = [];
      const mockLlm: VoiceDirectorLlm.VoiceDirectorLlm["Service"] = {
        respond: (input) => {
          seenUtterances.push(input.utterance);
          if (/codex subscription expired/i.test(input.utterance)) {
            return Effect.succeed({
              kind: "answer",
              speech:
                "Got it — Codex looks expired. Want me to queue a task to switch those lanes over to local Qwen4 or Neon?",
            });
          }
          if (/god bless/i.test(input.utterance)) {
            return Effect.succeed({
              kind: "answer",
              speech: "Right back at you! Anything else you want me to handle?",
            });
          }
          return Effect.succeed(null);
        },
      };

      return Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        const store = yield* DirectorStore.DirectorStore;
        yield* store.command(
          {
            _tag: "item.create",
            title: "Model provider codex is signed out",
            spec: "Reconnect Codex so platform engineering can resume.",
            priority: "urgent",
          },
          "director",
        );
        const seededBoard = yield* store.board;
        const codexItem = seededBoard.items.find((entry) => entry.title.includes("codex"))!;
        yield* store.escalate({
          itemId: codexItem.id,
          question: "Codex needs a fresh sign-in in Provider Accounts.",
          kind: "allow",
          actor: "director",
        });

        const started = yield* tools.turn({ callId: "call-conv-1", action: "start" });
        assert.include(started.speech, "?");

        // Answering a specific offer opens only the offered live card.
        const answeredYes = yield* tools.turn({
          callId: "call-conv-1",
          action: "utterance",
          text: "yes",
        });
        assert.strictEqual(answeredYes.tool, "open_screen_action");
        assert.equal(answeredYes.actions?.[0]?.kind, "open_provider_auth");
        assert.equal(answeredYes.actions?.[0]?.providerId, "codex");
        assert.isTrue(answeredYes.actions?.[0]?.autoOpen);

        // Mentioning "codex subscription expired" must NOT be hijacked by the spending hard-stop!
        const switchReply = yield* tools.turn({
          callId: "call-conv-1",
          action: "utterance",
          text: "I think our Codex subscription expired so you can switch it to Neon or the local Qwen4 model",
        });
        assert.strictEqual(switchReply.tool, "conversational_answer");
        assert.notInclude(switchReply.speech.toLowerCase(), "spending and billing");
        assert.include(switchReply.speech, "local Qwen4");

        // Casual pleasantry reaches the LLM instead of the canned feature menu.
        const thanksReply = yield* tools.turn({
          callId: "call-conv-1",
          action: "utterance",
          text: "God bless you.",
        });
        assert.strictEqual(thanksReply.tool, "conversational_answer");
        assert.include(thanksReply.speech, "Right back at you");
        assert.deepStrictEqual(seenUtterances, [
          "I think our Codex subscription expired so you can switch it to Neon or the local Qwen4 model",
          "God bless you.",
        ]);
      }).pipe(Effect.provide(layerWithExtras([], mockLlm)));
    },
  );

  it.effect(
    "handles answering the greeting with yes and casual pleasantries cleanly even when no LLM is configured",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        const store = yield* DirectorStore.DirectorStore;
        yield* store.command(
          {
            _tag: "item.create",
            title: "Model provider codex is signed out",
            spec: "Reconnect Codex so platform engineering can resume.",
            priority: "urgent",
          },
          "director",
        );
        const seededBoard = yield* store.board;
        const codexItem = seededBoard.items.find((entry) => entry.title.includes("codex"))!;
        yield* store.escalate({
          itemId: codexItem.id,
          question: "Codex needs a fresh sign-in in Provider Accounts.",
          kind: "allow",
          actor: "director",
        });

        yield* tools.turn({ callId: "call-offline-1", action: "start" });
        const opened = yield* tools.turn({
          callId: "call-offline-1",
          action: "utterance",
          text: "yes",
        });
        assert.strictEqual(opened.tool, "open_screen_action");
        assert.isTrue(opened.actions?.[0]?.autoOpen);

        const social = yield* tools.turn({
          callId: "call-offline-1",
          action: "utterance",
          text: "God bless you.",
        });
        assert.strictEqual(social.tool, "conversational_answer");
        assert.include(social.speech, "You're welcome");
      }).pipe(Effect.provide(layer(true))),
  );
});

describe("VoiceDirectorLlm parsing and local gateway", () => {
  it("strips think blocks and salvages conversational JSON whose kind drifted without executing malformed mutations", () => {
    const salvaged = VoiceDirectorLlm.parseVoiceDirectorLlmOutput(
      '<think>Need to ask which model they prefer</think>{"kind":"clarify","speech":"Got it — would you like me to switch to Neon or local Qwen4?"}',
    );
    assert.deepStrictEqual(salvaged, {
      kind: "answer",
      speech: "Got it — would you like me to switch to Neon or local Qwen4?",
    });

    const malformedMutation = VoiceDirectorLlm.parseVoiceDirectorLlmOutput(
      JSON.stringify({ kind: "propose_change", speech: "Paused", change: { action: "bogus" } }),
    );
    assert.isNull(malformedMutation);
  });

  it.effect(
    "keeps the voice context local when the local gateway fails even with a remote provider configured",
    () => {
      const requested: Array<{ url: string; model: string }> = [];
      const fakeSettings = ServerSettingsService.layerTest({
        textGenerationModelSelection: {
          instanceId: "local" as never,
          model: "qwen4-35b-a3b",
        },
        providerInstances: {
          ["local" as never]: {
            driver: "claudeAgent" as never,
            displayName: "Local GPU",
            enabled: true,
            environment: [{ name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:4017" }],
            config: {
              customModels: [{ slug: "qwen4-35b-a3b", name: "Qwen4 35B" }],
            },
          },
          ["cheaperinference" as never]: {
            driver: "claudeAgent" as never,
            displayName: "CheaperInference",
            enabled: true,
            environment: [
              { name: "ANTHROPIC_BASE_URL", value: "https://api.cheaperinference.com" },
              {
                name: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                value: "deepseek/deepseek-v4.1-flash-1017",
              },
            ],
            config: { customModels: [] },
          },
        },
      });
      const fakeModelShares = Layer.succeed(ModelShares.ModelShares, {
        create: () => Effect.die("unexpected"),
        list: Effect.succeed([]),
        shareableProviders: Effect.succeed([]),
        revoke: () => Effect.die("unexpected"),
        authorize: () => Effect.succeedNone,
        resolveUpstream: () => Effect.die("unexpected"),
        resolveEndpoint: (instanceId) =>
          Effect.succeed(
            instanceId === "local"
              ? Option.some({
                  baseUrl: "http://127.0.0.1:4017",
                  headers: { Authorization: "Bearer local-test" },
                })
              : instanceId === "cheaperinference"
                ? Option.some({
                    baseUrl: "https://api.cheaperinference.com",
                    headers: { Authorization: "Bearer ci-test" },
                  })
                : Option.none(),
          ),
      });
      const fakeHttp = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const body =
            request.body._tag === "Uint8Array"
              ? (JSON.parse(new TextDecoder().decode(request.body.body)) as { model?: string })
              : {};
          requested.push({ url: request.url, model: body.model ?? "" });
          if (request.url.startsWith("http://127.0.0.1:4017/")) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("busy", { status: 503 })),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      kind: "answer",
                      speech: "Switching that lane over to local Qwen4 makes sense.",
                    }),
                  },
                ],
              }),
            ),
          );
        }),
      );
      const testLayer = VoiceDirectorLlm.VoiceDirectorLlm.layer.pipe(
        Layer.provide(fakeSettings),
        Layer.provide(fakeModelShares),
        Layer.provide(fakeHttp),
      );

      return Effect.gen(function* () {
        const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
        const result = yield* llm.respond({
          utterance: "Switch Codex to local Qwen4",
          board: sample,
          agents: [{ id: "desk", name: "Client Delivery Desk" }],
          approvals: [],
          history: [],
          lastReferencedItemId: null,
          lastReferencedAgentId: null,
          pendingReadBack: null,
          now,
        });
        assert.isNull(result);
        assert.deepStrictEqual(requested, [
          { url: "http://127.0.0.1:4017/v1/messages", model: "qwen4-35b-a3b" },
        ]);
      }).pipe(Effect.provide(testLayer));
    },
  );
});

describe("VoiceDirectorTools live replies", () => {
  const liveReply = (patch: Partial<VoiceDirectorTools.LiveReply> = {}) => ({
    say: () => Effect.void,
    said: () => "",
    gone: Effect.never,
    isGone: () => false,
    expectReply: Effect.void,
    acknowledged: () => false,
    ...patch,
  });
  const callId = "call-live";
  let decide: (
    input: VoiceDirectorLlm.VoiceDirectorLlmInput,
  ) => VoiceDirectorLlm.VoiceDirectorLlmDecision | null = () => null;
  const liveCall = Effect.gen(function* () {
    const store = yield* changeSetup;
    const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
    yield* tools.turn({ callId, action: "start" });
    const say = (text: string, live = liveReply(), heard?: string) =>
      tools.turn(
        { callId, action: "utterance", text, ...(heard !== undefined ? { heard } : {}) },
        live,
      );
    return { store, tools, say };
  });

  it.effect(
    "answers a question that follows a reply without the name, but never acts on it",
    () => {
      const decisions: VoiceDirectorLlm.VoiceDirectorLlmDecision[] = [
        { kind: "answer", speech: "Because it is calm." },
        { kind: "propose_change", change: { action: "pause_agent", agentId: "desk" } },
      ];
      let asked = 0;
      const llm: VoiceDirectorLlm.VoiceDirectorLlm["Service"] = {
        respond: () => Effect.succeed(null),
        converse: () => Effect.sync(() => decisions[asked++] ?? null),
      };
      return Effect.gen(function* () {
        const { tools, say } = yield* liveCall;
        yield* say("Director, what's the status?");
        tools.noteSpoken?.(callId, "Everything is calm.", false, now);
        assert.equal((yield* say("Why is that?")).speech, "Because it is calm.");
        const acted = yield* say("Why is that?");
        assert.equal(acted.speech, 'Do you want me to look into "Why is that"?');
        assert.isFalse(acted.pending);
        assert.isEmpty(acted.actions ?? []);

        // On the older route the same words are not for the Director.
        assert.equal(
          (yield* tools.turn({ callId, action: "utterance", text: "Why is that?" })).speech,
          "",
        );
        assert.equal(asked, 2);
      }).pipe(Effect.provide(layerWithExtras([], llm)));
    },
  );

  const answering = (
    decision: VoiceDirectorLlm.VoiceDirectorLlmDecision,
    heard: string[] = [],
  ): VoiceDirectorLlm.VoiceDirectorLlm["Service"] => ({
    respond: () => Effect.succeed(null),
    converse: (input, _, options) =>
      Effect.sync(() => {
        heard.push(input.utterance);
        // The model is what tells talk in the room from a reply.
        if (!input.utterance.includes(kitchen)) return decision;
        options?.unmet?.("not_for_me");
        return null;
      }),
  });
  const kitchen = "We should paint the kitchen.";
  const status = "Director, what's the status?";
  const because = { kind: "answer", speech: "Because it is calm." } as const;

  it.effect("does not answer its own voice", () => {
    const heard: string[] = [];
    return Effect.gen(function* () {
      const { tools, say } = yield* liveCall;
      yield* say(status);
      const reply = "Two are running. What is next is the booking page, when the import is done.";
      tools.noteSpoken?.(callId, reply, false, now);
      for (const echo of [
        "What is next?",
        "When the import is done",
        "What is the booking import?",
      ]) {
        const silent = yield* say(echo);
        assert.equal(silent.speech, "", echo);
        // The device may ask for it again: it can have been the person saying the same words.
        assert.isTrue(silent.echo, echo);
      }
      assert.isEmpty(heard);
      const answered = yield* say("Why is that?");
      assert.equal(answered.speech, "Because it is calm.");
      assert.isUndefined(answered.echo);
    }).pipe(Effect.provide(layerWithExtras([], answering(because, heard))));
  });

  it.effect(
    "knows an answer that the computer gave for its own voice, and only while it lasts",
    () => {
      const heard: string[] = [];
      return Effect.gen(function* () {
        const { tools, say } = yield* liveCall;
        yield* say(status);
        yield* TestClock.adjust("1 minute");
        yield* tools.noteSaying?.(callId, "Opening the booking notes for you.") ?? Effect.void;
        assert.equal((yield* say("Opening the booking notes")).speech, "");
        assert.isEmpty(heard);
        assert.equal((yield* say("Why is that?")).speech, "Because it is calm.");
        // Long after the sound of it, the same words are a person's.
        yield* TestClock.adjust("1 minute");
        yield* tools.noteSaying?.(callId, "Going back.") ?? Effect.void;
        yield* say("Director, what are the booking notes for?");
        assert.lengthOf(heard, 2);
      }).pipe(Effect.provide(layerWithExtras([], answering(because, heard))));
    },
  );

  it.effect("offers to look into a follow-up it can't answer, with no sound before that", () => {
    let presence = 0;
    const live = liveReply({
      acknowledged: () => presence > 0,
      expectReply: Effect.sync(() => void presence++),
    });
    return Effect.gen(function* () {
      const { tools, say } = yield* liveCall;
      yield* say(status);
      tools.noteSpoken?.(callId, "Everything is calm.", false, now);
      assert.equal(
        (yield* say("Why is that?", live)).speech,
        'Do you want me to look into "Why is that"?',
      );
      assert.equal(presence, 0);
    }).pipe(
      Effect.provide(
        layerWithExtras(
          [],
          answering({ kind: "propose_change", change: { action: "pause_agent", agentId: "desk" } }),
        ),
      ),
    );
  });

  it.effect("answers a plain question without the name for the whole call", () => {
    const heard: string[] = [];
    return Effect.gen(function* () {
      const { tools, say } = yield* liveCall;
      yield* say(status);
      tools.noteSpoken?.(callId, "Everything is calm.", false, now);
      yield* TestClock.adjust("10 minutes");
      for (const question of [
        "Is that good enough, do you think?",
        "What would you do next if you were me?",
        "Would music make the video better?",
        "Could we finish it today?",
        "Can you say that again more simply?",
        "Good morning, how are you doing today?",
        "What was wrong with the old address book?",
        "Is dark mode done, then?",
      ])
        assert.equal((yield* say(question)).speech, "Because it is calm.", question);
      const asked = heard.length;
      for (const aside of [
        "Sam, can you grab the door?",
        "What did you want for dinner, Sam?",
        "Is Sam there? I'm on the phone with the bank",
        kitchen,
      ]) {
        // Only what names nobody is left to the model.
        assert.lengthOf(heard, asked);
        const left = yield* say(aside);
        assert.equal(left.speech, "", aside);
        assert.isTrue(left.ignored, aside);
      }
    }).pipe(Effect.provide(layerWithExtras([], answering(because, heard))));
  });

  describe("the voice of the person calling", () => {
    const withLock = (
      extras: ReturnType<typeof layerWithExtras>,
      done: string[],
      news: { learned: boolean } = { learned: false },
      seen: string[] = [],
      by: VoiceLock.WhoSaid["by"] = "unknown",
    ) => {
      const clip = { pcm: Buffer.alloc(2), text: "", at: 0 };
      const status = { available: true, enrolled: false, on: false, enrolledAt: null };
      return extras.pipe(
        Layer.provide(
          Layer.succeed(VoiceLock.VoiceLock, {
            status: Effect.succeed(status),
            change: ({ action }) => Effect.sync(() => (done.push(action), { status })),
            headers: () => Effect.succeed({}),
            heard: () => Effect.succeed(false),
            noteWords: () => Effect.void,
            whoSaid: () => Effect.succeed({ by, recording: null, used: false }),
            useWords: () => Effect.void,
            offer: () => Effect.void,
            callStarted: (id) => Effect.sync(() => void done.push(`started ${id}`)),
            callSeen: (id) => Effect.sync(() => void seen.push(id)),
            callEnded: (id) => Effect.sync(() => void done.push(`ended ${id}`)),
            recordingOf: (text) => Effect.succeed({ ...clip, text }),
            learnFrom: ({ text }) => Effect.sync(() => void done.push(`learn: ${text}`)),
            learnAgain: Effect.sync(() => void done.push("again")),
            takeNews: Effect.sync(() => {
              const { learned } = news;
              news.learned = false;
              return learned;
            }),
          }),
        ),
      );
    };

    it.effect("answers what was asked about a draft without the name when it is the owner's", () =>
      Effect.gen(function* () {
        const store = yield* changeSetup;
        const call = yield* fakeCall("call-draft");
        yield* call.say("Director, draft an email to Jessica");
        yield* call.say("that the timeline is ready");
        const [card] = (yield* store.board).items;
        assert.equal(card!.title, "Draft an Email to Jessica");
        assert.include(card!.question!, "the timeline is ready");
      }).pipe(Effect.provide(withLock(layerWithExtras([]), [], { learned: false }, [], "owner"))),
    );

    it.effect.each(["new_voice", "unclear", "unknown"] as const)(
      "leaves a draft's question open when the voice is %s and used no name",
      (by) =>
        Effect.gen(function* () {
          const store = yield* changeSetup;
          const call = yield* fakeCall("call-draft");
          yield* call.say("Director, draft an email to Jessica");
          const before = (yield* store.board).items.length;
          yield* call.say("that the timeline is ready");
          assert.lengthOf((yield* store.board).items, before);
          yield* call.say("Director, that the album is ready");
          const card = (yield* store.board).items.find((item) => item.title.startsWith("Draft"));
          assert.include(card!.question!, "the album is ready");
          assert.notInclude(card!.question!, "timeline");
        }).pipe(Effect.provide(withLock(layerWithExtras([]), [], { learned: false }, [], by))),
    );

    it.effect("is learned from what was said to the Director, and from nothing else", () => {
      const done: string[] = [];
      return Effect.gen(function* () {
        const { tools, say } = yield* liveCall;
        yield* say(status);
        assert.isTrue((yield* say(kitchen)).ignored);
        yield* tools.noteSaying?.(callId, "Two jobs finished overnight") ?? Effect.void;
        assert.equal((yield* say("Two jobs finished overnight", liveReply(), "")).speech, "");
        yield* tools.turn({ callId, action: "end" });
        assert.deepEqual(done, [`started ${callId}`, `learn: ${status}`, `ended ${callId}`]);
      }).pipe(Effect.provide(withLock(layerWithExtras([], answering(because)), done)));
    });

    it.effect("is forgotten and learned again when the person says so", () => {
      const done: string[] = [];
      return Effect.gen(function* () {
        const { say } = yield* liveCall;
        done.length = 0;
        assert.include((yield* say("Forget my voice.")).speech, "I've forgotten your voice");
        assert.include((yield* say("Director, learn my voice again.")).speech, "starting over");
        assert.deepEqual(done, ["delete", "again"]);
      }).pipe(Effect.provide(withLock(layerWithExtras([], answering(because)), done)));
    });

    it.effect("is listened for in a call that is under way, until it is given up on", () => {
      const done: string[] = [];
      const seen: string[] = [];
      return Effect.gen(function* () {
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        yield* tools.turn({ callId: "dropped", action: "start" });
        yield* tools.turn({ callId: "dropped", action: "utterance", text: status });
        assert.deepEqual(seen, ["dropped"]);
        yield* TestClock.adjust("4 hours");
        yield* tools.turn({ callId: "next", action: "start" });
        assert.deepEqual(
          done.filter((entry) => !entry.startsWith("learn")),
          ["started dropped", "ended dropped", "started next"],
        );
      }).pipe(Effect.provide(withLock(layerWithExtras([]), done, undefined, seen)));
    });

    it.effect("is mentioned once, at the start of the next call", () => {
      const news = { learned: true };
      return Effect.gen(function* () {
        const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
        const first = yield* tools.turn({ callId: "a", action: "start" });
        assert.isTrue(first.speech.startsWith("I know your voice now"), first.speech);
        const second = yield* tools.turn({ callId: "b", action: "start" });
        assert.notInclude(second.speech, "your voice");
      }).pipe(Effect.provide(withLock(layerWithExtras([], answering(because)), [], news)));
    });
  });

  it.effect("answers what would you do when it is asked by name", () =>
    Effect.gen(function* () {
      const { tools, say } = yield* liveCall;
      const question = "Director, what would you do next?";
      assert.equal((yield* say(question)).speech, "Because it is calm.");
      const off = yield* tools.turn({ callId, action: "utterance", text: question });
      // Said with its name, it is answered off the natural call too.
      assert.isNotEmpty(off.speech);
      assert.isUndefined(off.ignored);
    }).pipe(Effect.provide(layerWithExtras([], answering(because)))),
  );

  describe("taking something back", () => {
    const pause = "Director, pause everything";
    it.effect.each(["No, cancel that.", "No, don't do that.", "Not that one.", "No thanks."])(
      'drops the waiting change for "%s"',
      (words) =>
        Effect.gen(function* () {
          const { tools, say } = yield* liveCall;
          assert.isTrue((yield* say(pause)).pending);
          const dropped = yield* say(words);
          assert.equal(dropped.speech, "Okay, I won't do that.");
          assert.isFalse(dropped.pending);
          const late = yield* say("Director, confirm");
          assert.include(late.speech, "Nothing is waiting");
          assert.notInclude(late.speech, "Director, confirm");
          const board = yield* (yield* DirectorStore.DirectorStore).board;
          assert.isFalse(board.paused);
          // Off the natural call nothing has changed.
          assert.equal(
            (yield* tools.turn({ callId, action: "utterance", text: "Director, confirm" })).speech,
            "",
          );
        }).pipe(Effect.provide(layerWithExtras([], answering(because)))),
    );

    it.effect("tells a yes that came too early what waits, and that nothing does", () =>
      Effect.gen(function* () {
        const { say, tools } = yield* liveCall;
        const early = tools.turn(
          { callId, action: "utterance", text: "repeat that", unheard: true },
          liveReply(),
        );
        yield* say(pause);
        const again = yield* early;
        assert.isTrue(again.pending);
        assert.include(again.speech, "Director, confirm");
        yield* say("No, cancel that.");
        const none = yield* early;
        assert.isFalse(none.pending);
        assert.include(none.speech, "Nothing is waiting");
        const board = yield* (yield* DirectorStore.DirectorStore).board;
        assert.isFalse(board.paused);
      }).pipe(Effect.provide(layerWithExtras([], answering(because)))),
    );

    it.effect("answers a question that comes with the no", () =>
      Effect.gen(function* () {
        const { say } = yield* liveCall;
        const dropped = "Okay, I won't do that.";
        yield* say(pause);
        const said: string[] = [];
        const live = liveReply({
          say: (sentence) => Effect.sync(() => void said.push(sentence)),
          said: () => said.join(" "),
        });
        const answer = yield* say("No, not that. Is anything blocked?", live);
        assert.isTrue(answer.speech.startsWith(`${dropped} `), answer.speech);
        assert.isAbove(answer.speech.length, dropped.length + 5);
        assert.equal(said[0], dropped);
        assert.lengthOf(answer.speech.split(dropped), 2);
        assert.include((yield* say("Director, confirm")).speech, "Nothing is waiting");
        // A no with a yes behind it is still a no.
        yield* say(pause);
        yield* say("No, not that. Director, confirm.");
        const board = yield* (yield* DirectorStore.DirectorStore).board;
        assert.isFalse(board.paused);
      }).pipe(Effect.provide(layerWithExtras([], answering(because)))),
    );

    it.effect("goes quiet at a bare stop, and hears out a no to nothing", () =>
      Effect.gen(function* () {
        const { say } = yield* liveCall;
        yield* say(status);
        const stopped = yield* say("Stop.");
        assert.equal(stopped.speech, "");
        assert.isUndefined(stopped.ignored);
        assert.equal((yield* say("No, don't do that.")).speech, "Okay.");
      }).pipe(Effect.provide(layerWithExtras([], answering(because)))),
    );
  });

  it.effect("leaves what the call is about alone when a follow-up mentions something else", () => {
    const seen: Array<ReadonlyArray<string | null>> = [];
    return Effect.gen(function* () {
      const { tools, say } = yield* liveCall;
      yield* addDecision("Kim proofs", "confirm_done", "urgent");
      const other = yield* addDecision("Venue list");
      decide = (input) => {
        seen.push([input.lastReferencedItemId, input.lastReferencedAgentId]);
        return { ...because, referencedItemId: other, referencedAgentId: "desk" };
      };
      yield* say(status);
      tools.noteSpoken?.(callId, "Everything is calm.", false, now);
      const followUp = yield* say("Why is that?");
      assert.equal(followUp.speech, "Because it is calm.");
      yield* say("Director, what makes a good week?");
      assert.lengthOf(seen, 2);
      assert.deepEqual(seen[1], seen[0]);
      assert.notInclude(seen[1]!, other);
      // Asked by name, the same answer does move it.
      yield* say("Director, what makes a good month?");
      assert.deepEqual(seen[2], [other, "desk"]);
    }).pipe(
      Effect.provide(
        layerWithExtras([], {
          respond: () => Effect.succeed(null),
          converse: (input) => Effect.sync(() => decide(input)),
        }),
      ),
    );
  });

  it.effect("takes a yes for an offer to open something only straight after it", () =>
    Effect.gen(function* () {
      const { tools } = yield* liveCall;
      yield* addDecision("Kim proofs", "confirm_done", "urgent");
      const offered = (id: string) =>
        Effect.gen(function* () {
          const greeting = yield* tools.turn({ callId: id, action: "start" });
          assert.include(greeting.speech, "open it");
          tools.noteSpoken?.(id, greeting.speech, false, now);
          return (text: string) =>
            tools.turn({ callId: id, action: "utterance", text }, liveReply());
        });
      const asked = yield* offered("call-asked");
      assert.equal((yield* asked("Why is that?")).speech, "Because it is calm.");
      const late = yield* offered("call-late");
      const soon = yield* offered("call-soon");
      yield* TestClock.adjust("19 seconds");
      assert.isNotEmpty((yield* soon("yes")).actions ?? []);
      yield* TestClock.adjust("2 seconds");
      for (const yes of ["yes", "Go ahead"]) {
        assert.isEmpty((yield* asked(yes)).actions ?? [], yes);
        assert.isEmpty((yield* late(yes)).actions ?? [], yes);
      }
    }).pipe(Effect.provide(layerWithExtras([], answering(because)))),
  );

  it.effect("leaves a question that leans on words nobody heard to the room", () =>
    Effect.gen(function* () {
      const { tools, say } = yield* liveCall;
      const words = "Everything is calm and nothing at all is waiting on you today.";
      yield* TestClock.adjust("21 seconds");
      // The reply would have ended now, but was stopped after its first word.
      yield* say(status);
      tools.noteSpoken?.(callId, words, false, now + 21_000);
      yield* TestClock.adjust("18 seconds");
      assert.equal((yield* say("Why is that?", liveReply(), "Everything")).speech, "");
      // A question that says itself what it is about needs no reply before it.
      assert.equal(
        (yield* say("What was wrong with the old address book?")).speech,
        "Because it is calm.",
      );

      // Nothing of it was heard at all.
      yield* say(status);
      tools.noteSpoken?.(callId, words, false, now + 39_000);
      assert.equal((yield* say("Why is that?", liveReply(), "")).speech, "");
    }).pipe(Effect.provide(layerWithExtras([], answering(because)))),
  );

  describe("a change nobody heard about", () => {
    const pause = "Director, pause everything";
    const chatter = kitchen;
    const paused = Effect.gen(function* () {
      const call = yield* liveCall;
      yield* call.say(pause);
      const done = yield* call.say("Director, confirm");
      assert.isTrue((yield* call.store.board).paused);
      assert.include(done.speech, "Done");
      return { ...call, done: done.speech };
    });
    const provided = Effect.provide(layerWithExtras([], answering(because)));

    it.effect("is told once, before the next answer, however long that takes", () =>
      Effect.gen(function* () {
        const { store, say, done } = yield* paused;
        const events = (yield* store.board).recentEvents.length;
        assert.equal((yield* say(chatter, liveReply(), "")).speech, "");
        yield* TestClock.adjust("9 minutes");
        const said: string[] = [];
        const live = liveReply({
          say: (sentence) => Effect.sync(() => void said.push(sentence)),
          said: () => said.join(" "),
        });
        const next = yield* say("What would make this week calmer?", live);
        assert.equal(next.speech, `${done} Because it is calm.`);
        assert.equal(said[0], done);
        assert.equal((yield* say("What would make this week calmer?")).speech, because.speech);
        assert.lengthOf((yield* store.board).recentEvents, events);
      }).pipe(provided),
    );

    it.effect("is told again only when too little of it was heard", () =>
      Effect.gen(function* () {
        const { say, done } = yield* paused;
        const again = yield* say(status, liveReply(), "Done.");
        assert.isTrue(again.speech.startsWith(done), again.speech);
        // The telling itself was cut off before a word of it was heard.
        const third = yield* say(status, liveReply(), "");
        assert.isTrue(third.speech.startsWith(done), third.speech);
        const enough = done.split(" ").slice(0, 5).join(" ");
        assert.notInclude((yield* say(status, liveReply(), enough)).speech, done);
      }).pipe(provided),
    );

    it.effect("answers a second yes, instead of saying that nothing waits", () =>
      Effect.gen(function* () {
        const { tools, say, done } = yield* paused;
        assert.equal((yield* say("Director, confirm", liveReply(), "")).speech, done);
        const early = { callId, action: "utterance", text: "repeat that", unheard: true } as const;
        assert.equal((yield* tools.turn({ ...early, heard: "" }, liveReply())).speech, done);
        assert.include((yield* tools.turn(early, liveReply())).speech, "Nothing is waiting");
      }).pipe(provided),
    );

    it.effect("still waits after it heard its own voice", () =>
      Effect.gen(function* () {
        const { tools, say, done } = yield* paused;
        // Read out from a page, and picked up again by the microphone.
        yield* tools.noteSaying?.(callId, "Pause the desk agent") ?? Effect.void;
        const echo = yield* say("Pause the desk agent", liveReply(), "");
        assert.equal(echo.speech, OWN_VOICE);
        const next = yield* say("What would make this week calmer?", liveReply(), "");
        assert.isTrue(next.speech.startsWith(done), next.speech);
      }).pipe(provided),
    );

    it.effect("stays as it was without the natural call", () =>
      Effect.gen(function* () {
        const { tools, done } = yield* paused;
        const next = yield* tools.turn({
          callId,
          action: "utterance",
          text: status,
          heard: "",
        });
        assert.notInclude(next.speech, done);
      }).pipe(provided),
    );
  });

  it.effect("goes on only from a first half it heard itself, and not from talk in the room", () => {
    const heard: string[] = [];
    return Effect.gen(function* () {
      const { tools, say } = yield* liveCall;
      const goOn = (continues: string, text: string) =>
        tools.turn({ callId, action: "utterance", text, heard: "", continues }, liveReply());
      const rest = "make this week calmer?";
      const cut = yield* say("Would a day off");
      assert.isUndefined(cut.aside);
      yield* goOn("Would a day off", rest);
      assert.equal(heard.at(-1), `Would a day off ${rest}`);

      yield* say("Would a day off");
      yield* goOn("Would a week off", "make things calmer?");
      assert.notInclude(heard.at(-1), "week off");

      const aside = yield* say(kitchen);
      assert.include(aside, { speech: "", ignored: true, aside: true });
      yield* goOn(kitchen, "What would make this week calmer?");
      assert.equal(heard.at(-1), "What would make this week calmer?");
    }).pipe(Effect.provide(layerWithExtras([], answering(because, heard))));
  });

  it.effect("never leads from an acknowledged question to something to confirm", () => {
    const llm: VoiceDirectorLlm.VoiceDirectorLlm["Service"] = {
      respond: () => Effect.succeed(null),
      converse: () =>
        Effect.succeed({
          kind: "propose_change",
          change: { action: "pause_agent", agentId: "desk" },
        }),
    };
    return Effect.gen(function* () {
      const { say } = yield* liveCall;
      const reply = yield* say(
        "Director, what would make this week calmer?",
        liveReply({ acknowledged: () => true }),
      );
      assert.isFalse(reply.pending);
      assert.isTrue((yield* say("Director, what would make this week calmer?")).pending);
    }).pipe(Effect.provide(layerWithExtras([], llm)));
  });

  it.effect("asks again when the yes came before the read-back was heard out", () =>
    Effect.gen(function* () {
      const { store, tools, say } = yield* liveCall;
      const asked = yield* say("Pause the board");
      assert.isTrue(asked.pending);
      // Reported by the server's own stream closing, or by the next turn's `heard`.
      tools.noteSpoken?.(callId, asked.speech, true, now);
      assert.isTrue((yield* say("Director, confirm")).pending);
      assert.isFalse((yield* store.board).paused);
      assert.isTrue((yield* say("Director, confirm", liveReply(), "I'll pause")).pending);
      assert.isFalse((yield* store.board).paused);
      assert.isFalse((yield* say("Director, confirm")).pending);
      assert.isTrue((yield* store.board).paused);
    }).pipe(Effect.provide(layerWithExtras([]))),
  );

  it.effect.each([
    ["Director, what's the weather like in Rome?", false],
    ["Director, who won the match last night?", false],
    ["Director, will the delivery desk finish its job first?", true],
    ["Director, why is that?", true],
  ] as const)("keeps a change waiting only for words about it: %s", ([text, keeps]) =>
    Effect.gen(function* () {
      const { store, say } = yield* liveCall;
      const asked = yield* say("Director, pause the client delivery desk");
      assert.isTrue(asked.pending);
      const between = yield* say(text);
      assert.equal(between.pending, keeps);
      assert.include(between.speech, "It is sunny.");
      assert.equal(between.speech.startsWith("I'll leave that for now."), !keeps);
      yield* say("Director, confirm");
      assert.equal(
        (yield* store.board).lanes.some((lane) => lane.paused),
        keeps,
      );
    }).pipe(
      Effect.provide(
        layerWithExtras([], {
          // It takes every question for one about the change.
          respond: () =>
            Effect.succeed({ kind: "answer", speech: "It is sunny.", clarifiesPending: true }),
        }),
      ),
    ),
  );

  it.effect("gives the reason for an outage once to the room, and each time to its name", () => {
    let out = true;
    const llm: VoiceDirectorLlm.VoiceDirectorLlm["Service"] = {
      respond: () => Effect.succeed(null),
      converse: (_, __, options) =>
        Effect.sync(() => {
          if (!out) return because;
          options?.failed?.("unavailable");
          return null;
        }),
    };
    return Effect.gen(function* () {
      const { say } = yield* liveCall;
      const reason = "can't reach my language model";
      assert.include((yield* say("We should fix the website.")).speech, reason);
      for (const line of ["What do you make of today?", "Draft a note to the printer."]) {
        const quiet = yield* say(line);
        assert.equal(quiet.speech, "", line);
        assert.isTrue(quiet.ignored, line);
      }
      assert.include((yield* say("Director, what do you make of today?")).speech, reason);
      // The board needs no model, so what it can say is still said.
      assert.isNotEmpty((yield* say("What's blocked?")).speech);
      out = false;
      assert.equal((yield* say("What do you make of today?")).speech, because.speech);
      out = true;
      assert.include((yield* say("What do you make of today?")).speech, reason);
    }).pipe(Effect.provide(layerWithExtras([], llm)));
  });

  it.effect("gives one turn a single limit, however many prompts it takes", () => {
    let prompts = 0;
    const slow = Effect.suspend(() => {
      prompts++;
      return Effect.sleep("10 seconds").pipe(Effect.as(null));
    });
    return Effect.gen(function* () {
      const { say } = yield* liveCall;
      const asking = yield* Effect.forkChild(say("Director, what do you make of today?"));
      yield* TestClock.adjust("15 seconds");
      assert.include((yield* Fiber.join(asking)).speech, "took too long");
      assert.equal(prompts, 2);
    }).pipe(
      Effect.provide(
        layerWithExtras([], {
          respond: () => slow,
          converse: () => slow.pipe(Effect.andThen(slow), Effect.andThen(slow)),
        }),
      ),
    );
  });

  describe("a reply without the name", () => {
    const pauseIt = "Director, pause everything";
    const said = (...speech: string[]) => {
      const heard: string[] = [];
      const llm: VoiceDirectorLlm.VoiceDirectorLlm["Service"] = {
        respond: () => Effect.succeed(null),
        converse: (input) =>
          Effect.sync(() => {
            heard.push(input.utterance);
            const next = speech.length > 1 ? speech.shift()! : speech[0]!;
            return { kind: "answer", speech: next } as const;
          }),
      };
      return { heard, layer: layerWithExtras([], llm) };
    };

    it.effect.each([
      "I'm good, how are you?",
      "We should fix the website.",
      "Let's start with the first one.",
      "Yeah, let's do that one first.",
      "Hey, it's Sam.",
      "Hello, are you there?",
      "Okay.",
      "Thanks, that helps.",
    ])("gets an answer: %s", (text) => {
      const { layer } = said("Good to hear.");
      return Effect.gen(function* () {
        const { say } = yield* liveCall;
        yield* say(status);
        const heardOut = yield* say(text);
        assert.isNotEmpty(heardOut.speech);
        assert.isUndefined(heardOut.ignored);
        assert.isEmpty(heardOut.actions ?? []);
      }).pipe(Effect.provide(layer));
    });

    it.effect("says so when the model fails, instead of nothing", () =>
      Effect.gen(function* () {
        const { say } = yield* liveCall;
        const lost = yield* say("We should fix the website.");
        assert.include(lost.speech, "Can you say it again?");
        assert.isUndefined(lost.ignored);
      }).pipe(
        Effect.provide(
          layerWithExtras([], {
            respond: () => Effect.succeed(null),
            converse: () => Effect.succeed(null),
          }),
        ),
      ),
    );

    it.effect("runs what the Director offered on a yes, and still asks before a change", () => {
      const { layer } = said("It is busy. Want me to pause everything?");
      return Effect.gen(function* () {
        const { store, say } = yield* liveCall;
        yield* say("What do you make of today?");
        const asked = yield* say("Yes please");
        assert.isTrue(asked.pending);
        assert.isFalse((yield* store.board).paused);
        // A second yes only reads it again.
        const again = yield* say("Yes");
        assert.isTrue(again.pending);
        assert.include(again.speech, "pause the Director");
        assert.isFalse((yield* store.board).paused);
        yield* say("Director, confirm");
        assert.isTrue((yield* store.board).paused);
      }).pipe(Effect.provide(layer));
    });

    it.effect("lets a computer command drop what the Director offered", () => {
      const { layer } = said("It is busy. Want me to pause everything?");
      return Effect.gen(function* () {
        const { store, tools, say } = yield* liveCall;
        const agents = yield* AgentWorkspace.AgentWorkspace;
        yield* agents.save({
          agent: agent("chief", "Director", "thread-chief"),
          expectedRevision: 0,
        });
        yield* store.command({ _tag: "board.update", directorAgentId: "chief" }, "owner");
        yield* say("What do you make of today?");
        const command = yield* tools.interject!(callId, "open Notes");
        assert.isTrue(command?.take());
        assert.isFalse((yield* say("Yes")).pending);
        yield* say("Director, confirm");
        assert.isFalse((yield* store.board).paused);
      }).pipe(Effect.provide(layer));
    });

    it.effect("hears a quick yes, but not its own question coming back", () => {
      const offer = "Want me to pause everything?";
      const { layer } = said(`It is busy. ${offer}`);
      return Effect.gen(function* () {
        const { tools, say } = yield* liveCall;
        yield* say("What do you make of today?");
        tools.noteSpoken?.(callId, `It is busy. ${offer}`, false, now);
        // The microphone opens again before the last of the sound has left the room.
        const soon = liveReply({ spoken: { from: now + 200, to: now + 900 } });
        const echo = yield* say("Want me to pause everything", soon);
        assert.equal(echo.speech, "");
        assert.isTrue(echo.echo);
        const { pending } = yield* say("Yes", soon);
        assert.isTrue(pending);
      }).pipe(Effect.provide(layer));
    });

    it.effect("keeps an offer waiting while its own words come back as an order", () => {
      const offer = "Want me to pause everything?";
      const { layer } = said(`It is busy. ${offer}`);
      return Effect.gen(function* () {
        const { store, tools, say } = yield* liveCall;
        yield* say("What do you make of today?");
        if (tools.noteSaying) yield* tools.noteSaying(callId, `It is busy. ${offer}`);
        tools.noteSpoken?.(callId, `It is busy. ${offer}`, false, now);
        const soon = liveReply({ spoken: { from: now - 900, to: now + 200 } });
        assert.equal((yield* say("Pause everything", soon)).speech, "");
        assert.isFalse((yield* store.board).paused);
        assert.isTrue((yield* say("Yes")).pending);
      }).pipe(Effect.provide(layer));
    });

    it.effect(
      "does not act on its own question when the device cannot tell when it heard it",
      () => {
        const offer = "Want me to pause everything?";
        const { layer } = said(`It is busy. ${offer}`);
        return Effect.gen(function* () {
          const { store, tools, say } = yield* liveCall;
          yield* say("What do you make of today?");
          tools.noteSpoken?.(callId, `It is busy. ${offer}`, false, now);
          const untimed = yield* say("Pause everything");
          assert.deepEqual([untimed.speech, untimed.pending], ["", false]);
          assert.isFalse((yield* store.board).paused);
          assert.isTrue((yield* say("Yes")).pending);
        }).pipe(Effect.provide(layer));
      },
    );

    it.effect("never says a password back", () =>
      Effect.gen(function* () {
        const { say } = yield* liveCall;
        const asked = yield* say("The password is hunter two, save it");
        assert.isNotEmpty(asked.speech);
        assert.notInclude(asked.speech, "hunter");
        assert.notInclude((yield* say("Yes")).speech, "hunter");
      }).pipe(
        Effect.provide(
          layerWithExtras([], {
            respond: () => Effect.succeed(null),
            converse: (_input, _say, options) =>
              Effect.sync(() => {
                options?.unmet?.("needs_tools");
                return null;
              }),
          }),
        ),
      ),
    );

    it.effect("asks again after a word that anyone may say about anything", () => {
      const offer = "Want me to pause everything?";
      const { layer } = said(`It is busy. ${offer}`);
      return Effect.gen(function* () {
        const { say } = yield* liveCall;
        yield* say("What do you make of today?");
        for (const vague of ["Great.", "Right?", "Okay?"]) {
          const asked = yield* say(vague);
          assert.equal(asked.speech, offer, vague);
          assert.isFalse(asked.pending, vague);
        }
        assert.isTrue((yield* say("Yes")).pending);
      }).pipe(Effect.provide(layer));
    });

    it.effect("never takes a question it read from the board for its own offer", () => {
      const asked = "Want me to pause everything?";
      const { layer } = said(`The desk is waiting on you. ${asked}`);
      return Effect.gen(function* () {
        const { store, say } = yield* liveCall;
        yield* addDecision(asked, "confirm_done", "urgent");
        assert.include((yield* say("What do you make of today?")).speech, asked);
        assert.isFalse((yield* say("Yes")).pending);
        assert.isFalse((yield* store.board).paused);
      }).pipe(Effect.provide(layer));
    });

    it.effect("has nothing to say yes to after a greeting that offered nothing", () => {
      const { heard, layer } = said("Good to hear.");
      return Effect.gen(function* () {
        const { say } = yield* liveCall;
        assert.equal((yield* say("Yes")).speech, "Good to hear.");
        assert.deepEqual(heard, ["Yes"]);
      }).pipe(Effect.provide(layer));
    });

    it.effect("hears a quick word that it said itself, but well before the end", () => {
      const reply = "Sure, it is busy. Want me to pause everything?";
      const { layer } = said(reply);
      return Effect.gen(function* () {
        const { tools, say } = yield* liveCall;
        yield* say("What do you make of today?");
        tools.noteSpoken?.(callId, reply, false, now);
        tools.notePlayed?.(callId, now, null);
        const soon = liveReply({ spoken: { from: now + 200, to: now + 900 } });
        assert.isTrue((yield* say("Sure", soon)).pending);
      }).pipe(Effect.provide(layer));
    });

    it.effect("says an order back before a yes can start it", () =>
      Effect.gen(function* () {
        const { say } = yield* liveCall;
        const asked = yield* say("I need you to look at my gallery page");
        assert.equal(asked.speech, "Do you want me to look at your gallery page?");
      }).pipe(
        Effect.provide(
          layerWithExtras([], {
            respond: () => Effect.succeed(null),
            converse: (_input, _say, options) =>
              Effect.sync(() => {
                options?.unmet?.("needs_tools");
                return null;
              }),
          }),
        ),
      ),
    );

    it.effect("takes a yes for an offer once, straight after it, and heard in full", () => {
      const offer = "Want me to pause everything?";
      const { layer } = said(`It is busy. ${offer}`, `It is busy. ${offer}`, "Good.");
      return Effect.gen(function* () {
        const { tools, say } = yield* liveCall;
        yield* say("What do you make of today?");
        tools.noteSpoken?.(callId, `It is busy. ${offer}`, false, now);
        // Said over the offer, it may be a yes to something else.
        const over = yield* say("Yes", liveReply(), "It is");
        assert.equal(over.speech, offer);
        assert.isFalse(over.pending);
        yield* say("What do you make of today?");
        yield* TestClock.adjust("30 seconds");
        assert.isFalse((yield* say("Yes")).pending);
      }).pipe(Effect.provide(layer));
    });

    it.effect("drops a waiting change out loud when the talk moves on", () => {
      const { layer } = said("The gallery page.");
      return Effect.gen(function* () {
        const { store, say } = yield* liveCall;
        yield* say(pauseIt);
        const spoken: string[] = [];
        const live = liveReply({
          say: (sentence) => Effect.sync(() => void spoken.push(sentence)),
          said: () => spoken.join(" "),
        });
        const moved = yield* say("I was thinking about the gallery page.", live);
        assert.equal(moved.speech, "I'll leave that for now. The gallery page.");
        assert.isFalse(moved.pending);
        yield* say("Director, confirm");
        assert.isFalse((yield* store.board).paused);
      }).pipe(Effect.provide(layer));
    });
  });
});

describe("when the model gives no answer", () => {
  it.effect.each([
    ["not_set_up", "don't have one that's set up and working"],
    ["unavailable", "can't reach my language model"],
    ["slow", "took too long"],
    ["rejected", "couldn't check it"],
    ["unclear", "didn't follow that"],
    ["too_long", "one part at a time"],
    ["too_much", "more on the board than my language model can take in"],
  ] as const)("says the real reason: %s", ([why, words]) =>
    Effect.gen(function* () {
      yield* changeSetup;
      const call = yield* fakeCall("call-why");
      const reply = yield* call.say("Director, which photos suit a calm opening?");
      assert.include(reply.speech, words);
      assert.isFalse(reply.pending);
    }).pipe(
      Effect.provide(
        layerWithExtras([], {
          respond: (_, failed) =>
            Effect.sync(() => {
              failed?.(why);
              return null;
            }),
        }),
      ),
    ),
  );
});

describe("the next call", () => {
  it.effect("does not open on the last headline, and its offer follows what it named", () =>
    Effect.gen(function* () {
      yield* changeSetup;
      yield* addDecision("Gallery page");
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      const first = yield* tools.turn({ callId: "call-one", action: "start" });
      assert.include(first.speech, "First up, Gallery page.");
      yield* tools.turn({ callId: "call-one", action: "end" });
      const second = yield* tools.turn({ callId: "call-two", action: "start" });
      assert.include(second.speech, "Nothing new since we last spoke.");
      yield* tools.turn({ callId: "call-two", action: "end" });
      const booking = yield* addDecision("Booking page");
      const third = yield* tools.turn({ callId: "call-three", action: "start" });
      assert.include(third.speech, "First up, Booking page.");
      const opened = yield* tools.turn({
        callId: "call-three",
        action: "utterance",
        text: "Yes",
      });
      assert.isTrue(
        opened.actions?.some((action) => Object.values(action).includes(booking)) === true,
      );
      yield* tools.turn({ callId: "call-three", action: "end" });
      // Half a day later the same list is worth hearing again.
      yield* TestClock.adjust("13 hours");
      const later = yield* tools.turn({ callId: "call-four", action: "start" });
      assert.notInclude(later.speech, "since we last spoke");
    }).pipe(Effect.provide(layerWithExtras([]))),
  );
});

describe("draft messages", () => {
  const ASK = "Director, draft an email to Jessica about her timeline";
  const itemsOf = Effect.flatMap(DirectorStore.DirectorStore, (store) => store.board).pipe(
    Effect.map((view) => view.items),
  );
  const drafting = <A, E, R>(use: Effect.Effect<A, E, R>, enabled = true, shadow = false) =>
    Effect.andThen(changeSetup, use).pipe(Effect.provide(layer(true, false, enabled, shadow)));

  it.effect("puts one card up that waits for its approval on screen, and says so", () =>
    drafting(
      Effect.gen(function* () {
        const call = yield* fakeCall("call-draft");
        const made = yield* call.say(ASK);
        assert.equal(made.tool, "draft_card");
        assert.isFalse(made.pending);
        assert.equal(
          made.speech,
          "A card for a draft of an email to Jessica is on your screen. Nothing has been written or sent. Your agent writes the draft once you approve the card there.",
        );
        const [card, ...more] = yield* itemsOf;
        assert.isEmpty(more);
        assert.equal(card!.title, "Draft an Email to Jessica");
        assert.equal(card!.state, "needs_owner");
        assert.equal(card!.questionKind, "allow");
        assert.equal(card!.laneAgentId, "desk");
        assert.equal(card!.attempts, 0);
        assert.include(card!.question!, 'It is to "Jessica".');
        assert.include(card!.question!, "her timeline");
        assert.include(card!.question!, "This is a draft only.");
        assert.deepEqual(made.screen, { title: card!.title, detail: card!.question! });
        assert.deepEqual(made.actions, [
          { kind: "open_item", itemId: card!.id, label: "Open the Draft Card" },
        ]);

        const again = yield* call.say("Director, draft an email to Jessica about her timeline.");
        assert.include(again.speech, "already on your screen");
        assert.lengthOf(yield* itemsOf, 1);
        yield* call.say("Director, draft a text to Sam about parking");
        assert.lengthOf(yield* itemsOf, 2);
      }),
    ),
  );

  it.effect("makes no card for words said without the Director's name", () =>
    drafting(
      Effect.gen(function* () {
        const call = yield* fakeCall("call-draft");
        const heard = yield* call.say("Draft an email to Jessica about her timeline");
        assert.notEqual(heard.tool, "draft_card");
        assert.isEmpty(yield* itemsOf);
      }),
    ),
  );

  it.effect("is not approved by any spoken yes", () =>
    drafting(
      Effect.gen(function* () {
        const call = yield* fakeCall("call-draft");
        yield* call.say(ASK);
        for (const words of [
          "yes",
          "Director, yes",
          "Director, confirm",
          "Director, approve it",
          "Director, approve the draft an email to Jessica card",
          "Director, retry it",
        ]) {
          yield* call.say(words);
          const [card, ...more] = yield* itemsOf;
          assert.isEmpty(more, words);
          assert.equal(card!.state, "needs_owner", words);
          assert.equal(card!.questionKind, "allow", words);
        }
      }),
    ),
  );

  it.effect("asks one short question for what is missing, and takes an answer with the name", () =>
    drafting(
      Effect.gen(function* () {
        const call = yield* fakeCall("call-draft");
        assert.equal(
          (yield* call.say("Director, draft an email to Jessica")).speech,
          "What should it say? Start with Director.",
        );
        for (const inTheRoom of ["that the parking is full", "never mind", "Is lunch here?"]) {
          assert.notEqual((yield* call.say(inTheRoom)).tool, "draft_card", inTheRoom);
          assert.isEmpty(yield* itemsOf, inTheRoom);
        }
        yield* call.say("Director, that the timeline is ready");
        const [card] = yield* itemsOf;
        assert.equal(card!.title, "Draft an Email to Jessica");
        assert.include(card!.question!, "the timeline is ready");
        assert.equal(card!.questionKind, "allow");

        yield* call.say("Director, draft an email to Sam");
        assert.equal((yield* call.say("Director, never mind")).speech, "Okay. I made no card.");
        yield* call.say("Director, the parking is behind the hall");
        assert.lengthOf(yield* itemsOf, 1);

        assert.equal(
          (yield* call.say("Director, draft an email about the trip to Paris")).speech,
          "Who is it for? Start with Director.",
        );
        yield* call.say("Director, the bride, Jessica");
        const items = yield* itemsOf;
        assert.lengthOf(items, 2);
        assert.isTrue(
          items.some((item) => item.question!.includes('It is to "the bride, Jessica".')),
        );
      }),
    ),
  );

  it.effect("never sends: it offers the draft instead", () =>
    drafting(
      Effect.gen(function* () {
        const call = yield* fakeCall("call-draft");
        const offered = yield* call.say("Director, send it");
        assert.include(offered.speech, "I never send from a call.");
        assert.isEmpty(yield* itemsOf);
        yield* call.say("Director, never mind");

        const sent = yield* call.say(
          "Director, send an email to Jessica saying the timeline is ready",
        );
        assert.equal(sent.tool, "draft_card");
        assert.include(sent.speech, "I never send from a call. You do that on screen.");
        assert.include(sent.speech, "Nothing has been written or sent.");
        const later = yield* call.say("Director, send it");
        assert.include(later.speech, "I never send from a call.");
        const [card, ...more] = yield* itemsOf;
        assert.isEmpty(more);
        assert.equal(card!.state, "needs_owner");
      }),
    ),
  );

  it.effect('makes a draft-only task of a request that ends in "and send it"', () =>
    drafting(
      Effect.gen(function* () {
        const call = yield* fakeCall("call-draft");
        yield* call.say("Director, draft an email to Jessica about her timeline and send it");
        const [card] = yield* itemsOf;
        assert.include(card!.question!, "This is a draft only.");
        assert.notMatch(card!.question!, /send it/);
        assert.notMatch(card!.spec, /send it"/);
        assert.include(card!.spec, "Never send, schedule, publish or post it");
      }),
    ),
  );

  it.effect.each([
    { enabled: false, shadow: false },
    { enabled: false, shadow: true },
    { enabled: true, shadow: true },
  ])("says it can't start one, and makes no card, with %o", ({ enabled, shadow }) =>
    drafting(
      Effect.gen(function* () {
        const call = yield* fakeCall("call-draft");
        const off = yield* call.say(ASK);
        assert.include(off.speech, "I can't start a draft");
        assert.isEmpty(yield* itemsOf);
      }),
      enabled,
      shadow,
    ),
  );

  it.effect.each(["retry", "approve", "cancel"] as const)(
    "takes no words for the writer by voice after the draft was approved: %s",
    (decision) =>
      Effect.gen(function* () {
        const store = yield* changeSetup;
        const call = yield* fakeCall("call-draft");
        yield* call.say(ASK);
        const [card] = yield* itemsOf;
        yield* store.command(
          { _tag: "item.answer", itemId: card!.id, decision: "approve" },
          "owner",
        );
        yield* store.escalate({
          itemId: card!.id,
          question: "Should it try again?",
          kind: "run_again",
          actor: "kernel",
        });
        const answered = yield* call.say("Director, have that one mention the parking");
        assert.equal(answered.tool, "needs_screen");
        yield* call.say("Director, confirm");
        const [after] = yield* itemsOf;
        assert.equal(after!.state, "needs_owner");
        assert.equal(after!.questionKind, "run_again");
      }).pipe(
        Effect.provide(
          layerWithExtras([], {
            respond: ({ board }) =>
              Effect.succeed({
                kind: "execute",
                speech: "Done.",
                execution: {
                  action: "answer_item",
                  itemId: board.items[0]!.id,
                  decision,
                  note: "Mention the parking.",
                },
              }),
          }),
        ),
      ),
  );

  it.effect("says so when there is no agent to write it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const call = yield* fakeCall("call-draft");
      const none = yield* call.say(ASK);
      assert.include(none.speech, "there is no agent here to write it");
      assert.isEmpty(yield* itemsOf);
    }).pipe(Effect.provide(layer(true))),
  );
});
