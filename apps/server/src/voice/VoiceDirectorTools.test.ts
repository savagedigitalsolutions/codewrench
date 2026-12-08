import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  ThreadId,
  type AgentApproval,
  type DirectorBoard,
  type DirectorItem,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as AgentApprovals from "../agents/AgentApprovals.ts";
import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";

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
    title: "Send the Chauna gallery link",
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
    assert.include(speech, "1 item needs you: Send the Chauna gallery link.");
    assert.include(speech, "Spent $4.20 of $20.00 today.");
    assert.include(
      VoiceDirectorTools.boardStatus(board([], { paused: true, mode: "shadow" }), names, now),
      "only records what it would do, and paused.",
    );
  });

  it("whats_blocked puts the owner's questions first and skips work only waiting for a slot", () => {
    const speech = VoiceDirectorTools.whatsBlocked(sample);
    assert.strictEqual(
      speech,
      "Send the Chauna gallery link needs you: May I send the gallery link to the client? Refresh the pricing page is waiting: earlier work is not done yet.",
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
      VoiceDirectorTools.itemDetail(sample, "chauna", names, now),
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

const layer = (voiceDirectorCall: boolean) =>
  VoiceDirectorTools.layer.pipe(
    Layer.provideMerge(DirectorStore.layer),
    Layer.provideMerge(AgentWorkspace.layer),
    Layer.provideMerge(
      ServerSettingsService.layerTest({ director2: { voiceDirectorCall, enabled: true } }),
    ),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
  );

describe("VoiceDirectorTools service", () => {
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
  it.effect("reads a change back and runs it only after a fresh yes", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const call = yield* fakeCall("call-0002");
      const asked = yield* call.say("Have the client delivery desk chase the Kim album");
      assert.isTrue(asked.pending);
      assert.strictEqual(
        asked.speech,
        'I\'ll add "Chase the kim album" to the board for Client Delivery Desk. Say yes to confirm.',
      );
      assert.strictEqual((yield* store.board).items.length, 0);

      const yes = yield* call.say("Yes, go ahead");
      assert.strictEqual(yes.speech, 'Done. "Chase the kim album" is on the board.');
      const items = (yield* store.board).items;
      assert.strictEqual(items.length, 1);
      assert.strictEqual(items[0]!.origin, "voice");
      assert.strictEqual(items[0]!.laneAgentId, "desk");

      // The same yes again finds nothing waiting and creates nothing.
      const again = yield* call.say("yes");
      assert.isTrue(again.handled);
      assert.strictEqual((yield* store.board).items.length, 1);
    }).pipe(Effect.provide(layer(true))),
  );

  it.effect("a yes after a minute, a no, or a new request leaves the board alone", () =>
    Effect.gen(function* () {
      const store = yield* changeSetup;
      const call = yield* fakeCall("call-0003");
      yield* call.say("pause everything");
      yield* TestClock.adjust("61 seconds");
      assert.strictEqual(
        (yield* call.say("yes")).speech,
        "That has timed out. Say the request again if you still want it.",
      );
      yield* call.say("pause everything");
      assert.strictEqual((yield* call.say("never mind")).speech, "Okay, I won't do that.");
      yield* call.say("pause everything");
      assert.strictEqual((yield* call.say("what's blocked?")).tool, "whats_blocked");
      assert.isTrue((yield* call.say("yes")).handled);
      assert.isFalse((yield* store.board).paused);

      yield* call.say("pause everything");
      assert.strictEqual((yield* call.say("yep")).speech, "Done. The Director is paused.");
      assert.isTrue((yield* store.board).paused);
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
        "Nothing was waiting for a yes. Running work keeps going; to stop something, say cancel and its name.",
      );
      const cancel = yield* call.say("cancel the correspondence backlog");
      assert.isTrue(cancel.pending);
      assert.strictEqual(
        (yield* store.board).items.find((item) => item.id === created.itemId)!.state,
        "queued",
      );
      yield* call.say("yes");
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
      yield* call.say("yes");
      assert.isTrue((yield* store.board).paused);
      assert.isTrue((yield* call.say("Resume the board")).pending);
      yield* call.say("yes");
      assert.isFalse((yield* store.board).paused);
      assert.isTrue((yield* call.say("Add a task to check logs to the board")).pending);
      yield* call.say("yes");
      assert.strictEqual((yield* store.board).items.length, 1);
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

describe("VoiceDirectorLlm parsing and context", () => {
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
        assert.include(safeAsk.speech, "Say yes to confirm.");

        // Asking a clarifying question preserves pending confirmation.
        const clarify = yield* call.say("Which one?");
        assert.isTrue(clarify.pending);
        assert.strictEqual(clarify.tool, "confirm_clarify");
        assert.include(clarify.speech, "Check the album proofs");

        // Fresh yes still confirms after clarification.
        const confirmed = yield* call.say("yes");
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
        yield* call.say("yes");
        assert.strictEqual(
          (yield* store.board).items.find((entry) => entry.id === created.itemId)!.state,
          "cancelled",
        );
      }).pipe(Effect.provide(layer(true))),
  );

  it.effect(
    "uses hybrid VoiceDirectorLlm fallback for conversational Q&A while routing LLM-proposed changes through safety gates and confirmation",
    () => {
      const callsReceived: Array<VoiceDirectorLlm.VoiceDirectorLlmInput> = [];
      const mockLlm: VoiceDirectorLlm.VoiceDirectorLlm["Service"] = {
        respond: (input) => {
          callsReceived.push(input);
          if (/why|how come/i.test(input.utterance)) {
            return Effect.succeed({
              kind: "answer",
              speech: "Client Delivery Desk is free right now and ready for new work.",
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

        // Open-ended conversational question routes to LLM with board context.
        const answer = yield* call.say("Why is nobody running anything?");
        assert.strictEqual(answer.tool, "conversational_answer");
        assert.include(answer.speech, "Client Delivery Desk is free");
        assert.strictEqual(callsReceived.length, 1);

        // LLM-proposed change MUST go through read-back + yes confirmation.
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
        assert.include(duringPending.speech, "Still waiting: say yes to confirm");

        // Saying yes confirms and executes the lane pause.
        yield* call.say("yes");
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

describe("VoiceDirectorTools conversational briefing and screen driving", () => {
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
      }).pipe(Effect.provide(layer(true))),
  );
});
