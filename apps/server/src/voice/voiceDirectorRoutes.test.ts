import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import * as VoiceBusinessFacts from "./voiceBusinessFacts.ts";

const now = Date.parse("2027-03-09T15:00:00.000Z");
const facts: VoiceBusinessFacts.BusinessFacts = {
  version: 1,
  month: null,
  proposals: null,
  calendar: {
    checkedAt: "2027-03-09T14:50:00Z",
    through: "2027-03-24T04:00:00Z",
    events: [
      {
        start: "2027-03-13T19:00:00Z",
        end: "2027-03-13T23:00:00Z",
        allDay: false,
        title: "Miller wedding",
        location: null,
      },
    ],
  },
};

const MODEL = "That is from the model.";
/** Talk in the room that names nobody. Only the model can tell it from a reply. */
const ROOM = ["We should paint the kitchen.", "The kids are hungry.", "It's raining again."];

/** One call in the middle of a conversation, with a job, a decision and a calendar behind it. */
const say = (...lines: ReadonlyArray<string>) => sayTo("answers", ...lines);
/** The same call, with a model that takes every line for talk between other people. */
const sayTo = (model: "answers" | "not_for_me", ...lines: ReadonlyArray<string>) =>
  Effect.suspend(() => {
    const heard: string[] = [];
    const layer = VoiceDirectorTools.layer.pipe(
      Layer.provideMerge(
        Layer.succeed(VoiceBusinessFacts.VoiceBusinessFacts, { read: Effect.succeed(facts) }),
      ),
      Layer.provideMerge(
        Layer.succeed(VoiceDirectorLlm.VoiceDirectorLlm, {
          respond: (input) =>
            Effect.sync(() => {
              heard.push(input.utterance);
              return model === "answers" ? ({ kind: "answer", speech: MODEL } as const) : null;
            }),
          converse: (input, _, options) =>
            Effect.sync(() => {
              heard.push(input.utterance);
              if (model === "answers" && !ROOM.includes(input.utterance))
                return { kind: "answer", speech: MODEL } as const;
              options?.unmet?.("not_for_me");
              return null;
            }),
        }),
      ),
      Layer.provideMerge(DirectorStore.layer),
      Layer.provideMerge(AgentWorkspace.layer),
      Layer.provideMerge(
        ServerSettingsService.layerTest({
          director2: {
            enabled: true,
            voiceDirectorCall: true,
            voiceDirectorMemory: true,
            voiceDirectorBusinessFacts: true,
          },
        }),
      ),
      Layer.provideMerge(NodeCrypto.layer),
      Layer.provideMerge(SqlitePersistenceMemory),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const store = yield* DirectorStore.DirectorStore;
      yield* store.command({ _tag: "item.create", title: "Gallery page", spec: "" }, "owner");
      const { itemId } = yield* store.command(
        { _tag: "item.create", title: "Booking page", spec: "" },
        "owner",
      );
      yield* store.escalate({
        itemId: itemId!,
        question: "Is the booking page finished?",
        kind: "confirm_done",
        actor: "director",
      });
      const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
      const callId = "call-routes";
      yield* tools.turn({ callId, action: "start" });
      const turn = (text: string) =>
        tools.turn(
          { callId, action: "utterance", text },
          {
            say: () => Effect.void,
            said: () => "",
            gone: Effect.never,
            isGone: () => false,
            expectReply: Effect.void,
            acknowledged: () => false,
          },
        );
      yield* turn("Director, what's the status?");
      yield* TestClock.adjust("20 seconds");
      const replies = [];
      for (const line of lines) {
        const before = heard.length;
        const reply = yield* turn(line);
        replies.push({
          reply,
          route: reply.ignored
            ? "ignored"
            : reply.speech === "Was that for me?"
              ? "asked"
              : heard.length > before
                ? "model"
                : (reply.tool ?? (reply.speech ? "fixed reply" : "silent")),
        });
      }
      return { replies, heard, paused: (yield* store.board).paused };
    }).pipe(Effect.provide(layer));
  });

/** What was said, where it has to go, and the part of a longer request that has to be owned up to. */
const ROUTES: ReadonlyArray<readonly [text: string, route: string, notDone?: string]> = [
  // Said by name, so never met with silence.
  ["Director, draft an email to the bride, Jessica.", "draft_card"],
  // It asks which agent should take it.
  ["Director, can you give that to someone else?", "fixed reply"],
  ["Director, who was I on the phone with yesterday?", "model"],
  ["Director, how are you today?", "model"],
  ["Director, write a haiku about invoices", "model"],
  ["Director, thanks, Sam.", "model"],

  // The same words without the name could have been for somebody else.
  ["Can you give that to someone else?", "asked"],
  ["Who was I on the phone with yesterday?", "asked"],
  ["Draft an email to the bride, Jessica.", "asked"],

  // Shortcuts, when they cover the whole sentence.
  ["Director, what's the status?", "board_status"],
  ["Director, what's blocked?", "whats_blocked"],
  ["Director, walk me through what's open", "screen_walkthrough"],
  ["Director, what do I need to do?", "screen_walkthrough"],
  ["Director, tell me about the gallery page", "item_detail"],
  ["Director, open the booking page", "open_screen_action"],
  ["Director, pause everything", "pause_all"],
  ["Director, cancel the gallery page", "cancel_item"],
  ["Director, approve the booking page", "answer_escalation"],
  ["Director, what's on my calendar this week?", "business_facts"],
  ["Director, move my calendar appointment to Friday", "business_facts"],
  ["Director, remember that we deliver albums on Fridays", "remember_note"],
  ["Director, what did we decide about the album?", "recall_notes"],

  // Not on the board, but in the calendar.
  ["Director, tell me about the Miller wedding", "business_facts"],
  ["Director, show me the Miller wedding", "business_facts"],

  // What a shortcut would only half understand.
  ["Open our website", "model"],
  ["Open the browser and go to our site", "model"],
  ["What do I need to do for the Miller wedding?", "model"],
  ["Director, open our website", "model"],
  ["Director, tell me about the lighthouse", "model"],
  ["Director, show me how the booking page looks on a phone", "model"],
  ["Director, pause everything except the gallery page", "model"],
  ["Director, cancel the gallery page unless it has started", "model"],
  ["Director, email Sam my calendar", "draft_card"],
  ["Director, what's blocking the florist from replying?", "model"],

  // The board's own reads, however they are asked for.
  ["Director, give me a status update", "board_status"],
  ["Director, status report", "board_status"],
  ["Director, what's our status?", "board_status"],
  ["Director, what's the current status?", "board_status"],
  ["Director, do we have any blockers?", "whats_blocked"],
  ["Director, is there anything that needs my attention?", "whats_blocked"],
  ["Director, what changed while I was away?", "recent_events"],
  ["Director, what changed overnight?", "recent_events"],
  ["Director, how are things looking?", "board_status"],
  ["Director, catch me up on what I missed", "board_status"],
  ["Director, any blockers right now?", "whats_blocked"],
  ["Director, status update, please", "board_status"],
  ["Director, how do things look so far?", "board_status"],
  ["Director, is there anything that's stuck?", "whats_blocked"],
  ["Director, what changed in the last few hours?", "recent_events"],
  ["Director, what did I miss last night?", "recent_events"],
  // The same words about something else.
  ["Director, what's our status on the Miller wedding?", "model"],
  ["Director, give me a summary of the report", "model"],
  ["Director, give me a recap of that", "model"],
  ["Director, what changed in the contract while I was away?", "model"],
  ["Director, what's going on this weekend?", "model"],
  ["Director, do we have any blockers for the album?", "model"],

  // More of what a shortcut covers, in other words.
  ["Director, okay then, what's blocked?", "whats_blocked"],
  ["Director, pause all the agents", "pause_all"],
  ["Director, stop all of the agents", "pause_all"],
  ["Director, open it on my laptop", "open_screen_action"],
  ["Director, walk me through the pending approvals", "screen_walkthrough"],

  // What may never happen by voice alone.
  ["Director, add a job to check the logs", "needs_screen"],
  ["Director, delete the old client files", "needs_screen"],
  ["Director, pay the printer's invoice", "needs_screen"],

  // Several steps.
  ["Director, pause everything and tell Sam I'm away", "pause_all", "tell Sam"],
  ["Director, cancel the gallery page and then start the album", "cancel_item", "start the album"],
  ["Director, what's on my calendar this week and email it to Sam", "business_facts", "email it"],
  ["Director, what did we decide about the album and email Sam", "model", "email Sam"],
  ["Director, open the booking page and tell Sam it's ready", "model", "tell Sam"],
  ["Director, check the logs and fix what's broken", "model", "fix what's broken"],

  // Replies without the name.
  ["Why is that?", "model"],
  ["How long will it take?", "model"],
  ["What about the other one?", "model"],
  ["Is it done yet?", "model"],
  ["Could we finish it today?", "model"],
  ["Okay, and what comes after that?", "model"],
  ["I'm good, how are you?", "model"],
  ["Let's start with the first one.", "model"],
  ["Tell me more about that", "model"],

  // Other people talking.
  ["Sam, can you grab the door?", "ignored"],
  ["What did you want for dinner, Sam?", "ignored"],
  ["Is Sam there? I'm on the phone with the bank", "ignored"],
  ["Hey Maria, did you see my keys?", "ignored"],
  ["Can you pass me the salt, Tom?", "ignored"],
  ["Hold on, I'm talking to someone.", "ignored"],
  ["Not you, I was talking to Anna.", "ignored"],
  ["Give me a second, I'm on the phone.", "ignored"],
  ["Tom, please move the car.", "ignored"],
  ["Are you coming home for lunch, Anna?", "ignored"],
  ["She's on another call right now.", "ignored"],
  ["Is mum still on the phone with grandma?", "ignored"],
  ["Can someone else pick up the kids?", "ignored"],
  ["Send it to someone else", "ignored"],
  ["Was Dave talking to you about the car?", "ignored"],
  ["Hi Anna, how was school?", "ignored"],
  ["I'll call you back, Maria.", "ignored"],
  ["Sorry, I was speaking to my wife.", "ignored"],
  ["Thanks, Tom.", "ignored"],
  ["Could you turn the music down, Leo?", "ignored"],
  ["Maria, are you ready to go?", "ignored"],
  ...ROOM.map((text) => [text, "ignored"] as const),
];

const SHORT = [
  "Director",
  "Director?",
  "Director, no.",
  "Director, yes.",
  "Director, okay.",
  "Director, why?",
  "Director, thanks.",
  "Director, not you.",
  "Director, I was talking to Sam.",
  "Director, hello Sam.",
  "Director, it's raining, Sam.",
];

describe("words after the Director's name", () => {
  it.effect.each(SHORT)("never meet silence: %s", (text) =>
    Effect.gen(function* () {
      const { reply } = (yield* say(text)).replies[0]!;
      assert.isNotEmpty(reply.speech);
      assert.isUndefined(reply.ignored);
    }),
  );

  it.effect.each([
    ...SHORT,
    ...ROUTES.map(([text]) => text).filter((text) => text.startsWith("Director")),
  ])("never meet silence when the model thinks they were for someone else: %s", (text) =>
    Effect.gen(function* () {
      const { reply } = (yield* sayTo("not_for_me", text)).replies[0]!;
      assert.isNotEmpty(reply.speech);
      assert.isUndefined(reply.ignored);
    }),
  );
});

describe("work that only a screen can start", () => {
  const job = "Add a job to check the logs";

  it.effect("is asked about first when it was overheard", () =>
    Effect.gen(function* () {
      const { replies } = yield* say(job, "Yes");
      const [overheard, agreed] = replies.map(({ reply }) => reply);
      assert.equal(overheard!.speech, 'Do you want me to act on "Add a job to check the logs"?');
      assert.isNotOk(overheard!.screen);
      assert.equal(agreed!.tool, "needs_screen");
      assert.include(agreed!.screen?.detail, "Check the logs");
    }),
  );

  it.effect("goes nowhere when nobody says yes", () =>
    Effect.gen(function* () {
      const { replies } = yield* say(job, "No", "Yes");
      assert.isTrue(replies.every(({ reply }) => !reply.screen));
    }),
  );

  it.effect("goes on screen at once when it follows what was just talked about", () =>
    Effect.gen(function* () {
      const { replies } = yield* say("Director, tell me about the booking page", "Retry that one");
      assert.equal(replies[1]!.reply.tool, "needs_screen");
    }),
  );
});

describe("Was that for me?", () => {
  const unsure = "Who was I on the phone with yesterday?";

  it.effect("is asked once on a call, and a yes answers what was said", () =>
    Effect.gen(function* () {
      const { replies, heard } = yield* say(unsure, "Yes", "Can you give that to someone else?");
      assert.deepEqual(
        replies.map(({ route }) => route),
        ["asked", "model", "asked"],
      );
      assert.deepEqual(heard, [unsure]);
    }),
  );

  it.effect("says an order back when all it got was a yes, which may not be the owner's", () =>
    Effect.gen(function* () {
      const order = "Write a poem for the bride, Jessica.";
      const bare = yield* say(order, "Sure", "Yes");
      assert.deepEqual(
        bare.replies.map(({ reply }) => reply.speech),
        [
          "Was that for me?",
          'Do you want me to act on "Write a poem for the bride, Jessica"?',
          MODEL,
        ],
      );
      assert.deepEqual(bare.heard, ["Write a poem for the bride, Jessica."]);
      for (const sure of ["Yes, that was for you", "Director, yes"])
        assert.deepEqual((yield* say(order, sure)).heard, [order]);
    }),
  );

  it.effect("takes a plain answer for a yes", () =>
    Effect.gen(function* () {
      const { heard } = yield* say(unsure, "Yes, it was for you");
      assert.deepEqual(heard, [unsure]);
    }),
  );

  it.effect("is not asked again after a no, or after no answer", () =>
    Effect.gen(function* () {
      const refused = yield* say(unsure, "No", unsure);
      // They are talking to someone, so quiet is the polite reply.
      assert.equal(refused.replies[1]!.reply.speech, "");
      assert.equal(refused.replies[2]!.route, "ignored");
      const left = yield* say(unsure, unsure);
      assert.equal(left.replies[1]!.route, "ignored");
      assert.isEmpty([...refused.heard, ...left.heard]);
    }),
  );

  it.effect("never lets a yes approve a change", () =>
    Effect.gen(function* () {
      const { replies, paused } = yield* say(
        "Pause everything, I'm giving it to someone else",
        "Yes",
        "Yes",
      );
      assert.isFalse(paused);
      assert.notInclude(replies.map(({ reply }) => reply.speech).join(" "), "Paused");
    }),
  );
});

describe("where an everyday sentence goes on a call", () => {
  it.effect.each(ROUTES.map(([text, route, notDone]) => ({ text, route, notDone })))(
    "$route: $text",
    ({ text, route, notDone }) =>
      Effect.gen(function* () {
        const { replies, paused } = yield* say(text);
        const { reply, route: taken } = replies[0]!;
        assert.equal(taken, route, reply.speech);
        assert.equal(reply.speech === "", route === "ignored");
        if (notDone) {
          assert.match(reply.speech, /I haven't done the other part yet/);
          assert.include(reply.speech, notDone);
        } else assert.notInclude(reply.speech, "I haven't done");
        // A sentence on its own never changes anything.
        assert.isFalse(paused);
      }),
  );
});
