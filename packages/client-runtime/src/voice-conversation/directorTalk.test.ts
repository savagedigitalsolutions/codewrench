import type { VoiceDirectorReply, VoiceDirectorStreamEvent } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createDirectorTalk,
  createQuestionCheck,
  createSayAgain,
  type TalkVoice,
} from "./directorTalk.ts";

type Request = Parameters<Parameters<typeof createDirectorTalk>[0]["request"]>[0];

const reply = (patch: Partial<VoiceDirectorReply> = {}): VoiceDirectorReply => ({
  handled: true,
  speech: "Pause the export?",
  tool: null,
  screen: null,
  pending: false,
  directorThreadId: null,
  directorName: "Director",
  ...patch,
});
const sentence = (index: number, text: string, filler = false): VoiceDirectorStreamEvent => ({
  type: "sentence",
  index,
  text,
  filler,
});

function setup(sound = true, deviceId?: Parameters<typeof createDirectorTalk>[0]["deviceId"]) {
  const requests: Request[] = [];
  const ends: ((result: { _tag: "Success" | "Failure" }) => void)[] = [];
  const cuts: ((heard: string) => void)[] = [];
  const finishes: ((all: boolean, heard: string) => void)[] = [];
  const voice = {
    sentence: vi.fn(),
    audio: vi.fn(),
    spoken: vi.fn(),
    finish: (onComplete?: (all: boolean, heard: string) => void) => {
      if (onComplete) finishes.push(onComplete);
    },
  } satisfies TalkVoice;
  const onSaid = vi.fn();
  const onHeard = vi.fn();
  const onReconnecting = vi.fn();
  const talk = createDirectorTalk({
    callId: "call",
    ...(deviceId ? { deviceId } : {}),
    request: (input) => {
      requests.push(input);
      return new Promise((resolve) => ends.push(resolve));
    },
    openVoice: (onCut) => {
      cuts.push(onCut);
      return sound ? voice : null;
    },
    speech: () => ({ voice: "any", speed: 1 }),
    onSaid,
    onHeard,
    onReconnecting,
  });
  return { talk, requests, ends, cuts, finishes, voice, onSaid, onHeard, onReconnecting };
}
// @effect-diagnostics-next-line globalTimers:off
const settled = () => new Promise<void>((resolve) => setTimeout(resolve));

describe("createQuestionCheck", () => {
  it("counts only the replies that name the question, once the server names it", () => {
    const holds = createQuestionCheck();
    expect(holds({ pending: true, pendingToken: "one" })).toBe(true);
    // It is still waiting, but these words were about something else.
    expect(holds({ pending: true })).toBe(false);
    expect(holds({ pending: true })).toBe(false);
    expect(holds({ pending: true, pendingToken: "one" })).toBe(true);
    expect(holds({ pending: true, pendingToken: "two" })).toBe(true);
    expect(holds({ pending: false })).toBe(false);
  });

  it("goes by the question alone for a server that never names one", () => {
    const holds = createQuestionCheck();
    expect(holds({ pending: false })).toBe(false);
    expect(holds({ pending: true })).toBe(true);
    expect(holds({ pending: true })).toBe(true);
  });
});

describe("createSayAgain", () => {
  it("asks for more than a cough, and not again before words over a reply got through", () => {
    const again = createSayAgain();
    expect(again.dropped(500)).toBe(false);
    expect(again.dropped(1_400)).toBe(true);
    expect(again.dropped(1_400)).toBe(false);
    again.answered();
    again.answered({ overReply: false });
    expect(again.dropped(1_400)).toBe(false);
    again.answered({ overReply: true });
    expect(again.dropped(1_400)).toBe(true);
  });
});

describe("createDirectorTalk", () => {
  it("stops the server when talked over, and tells the next turn what was heard", async () => {
    const t = setup();
    const answer = t.talk.ask("What needs me?", { endedAt: 0, transcriptAt: 300 }, vi.fn());
    t.requests[0]!.onEvent(sentence(0, "Two things need you."));
    t.cuts[0]!("Two things");

    expect(t.requests[0]!.signal.aborted).toBe(true);
    expect(await answer).toBeNull();
    expect(t.onSaid).toHaveBeenCalledWith("Two things…", null);
    // Late events belong to a reply nobody is listening to.
    t.requests[0]!.onEvent({ type: "reply", reply: reply({ pending: true }) });
    t.ends[0]!({ _tag: "Failure" });
    await settled();
    expect(t.onSaid).toHaveBeenCalledTimes(1);

    void t.talk.ask("Go on", undefined, vi.fn());
    expect(t.requests[1]!.turn.heard).toBe("Two things");
    void t.talk.ask("And then?", undefined, vi.fn());
    expect(t.requests[2]!.turn).not.toHaveProperty("heard");
  });

  it("says where the clock is with everything the person says", () => {
    const { talk, requests } = setup();
    void talk.ask("Remind me at 3 to call the florist", undefined, vi.fn());
    expect(requests[0]?.turn.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("names the computer it runs on only while there is one", () => {
    let mac: string | undefined;
    const t = setup(true, () => mac);
    void t.talk.ask("Open Notes", undefined, vi.fn());
    expect(t.requests[0]!.turn).not.toHaveProperty("deviceId");
    mac = "mac-1";
    void t.talk.ask("Open Notes", undefined, vi.fn());
    expect(t.requests[1]!.turn).toMatchObject({ deviceId: "mac-1" });
  });

  describe("a sentence that goes on after a pause", () => {
    const first = { startedAt: 0, endedAt: 1_000, transcriptAt: 1_300 };
    const next = (startedAt: number) => ({
      startedAt,
      endedAt: startedAt + 900,
      transcriptAt: startedAt + 1_200,
    });

    it("does not go on from words that were called off, or from a request to stop", async () => {
      for (const sound of [true, false]) {
        const t = setup(sound);
        const answer = t.talk.ask("Pause the export", first, vi.fn());
        t.talk.cancel();
        expect(t.requests[0]!.signal.aborted).toBe(true);
        expect(await answer).toBeNull();
        expect(t.onHeard).not.toHaveBeenCalled();
        void t.talk.ask("What is waiting?", next(1_500), vi.fn());
        expect(t.requests[1]!.turn).not.toHaveProperty("continues");
        t.cuts[1]!("");
        void t.talk.ask("Stop.", next(2_800), vi.fn());
        expect(t.requests[2]!.turn).not.toHaveProperty("continues");
        t.cuts[2]!("");
        void t.talk.ask("Who is on it?", next(4_000), vi.fn());
        expect(t.requests[3]!.turn).not.toHaveProperty("continues");
      }
    });

    it("sends what came before it, as long as nothing of the reply was heard", () => {
      const t = setup();
      void t.talk.ask("What is waiting", first, vi.fn());
      t.cuts[0]!("");
      void t.talk.ask("for me today?", next(2_800), vi.fn());
      expect(t.requests[1]!.turn).toMatchObject({ continues: "What is waiting", heard: "" });
      t.cuts[1]!("");
      void t.talk.ask("and tomorrow?", next(4_000), vi.fn());
      expect(t.requests[2]!.turn).toMatchObject({ continues: "for me today?" });
    });

    it("starts anew once part of the reply was heard, or after a longer silence", () => {
      const t = setup();
      void t.talk.ask("What is waiting?", first, vi.fn());
      t.requests[0]!.onEvent(sentence(0, "Two things need you."));
      t.cuts[0]!("Two things");
      void t.talk.ask("Which two?", next(2_800), vi.fn());
      expect(t.requests[1]!.turn).not.toHaveProperty("continues");
      t.cuts[1]!("");
      void t.talk.ask("Hello?", next(9_000), vi.fn());
      expect(t.requests[2]!.turn).not.toHaveProperty("continues");
    });

    it("does not go on from finished talk in the room, only from words that stopped short", () => {
      const t = setup();
      const ignored = (patch: Partial<VoiceDirectorReply>) => {
        t.requests.at(-1)!.onEvent({
          type: "reply",
          reply: reply({ speech: "", ignored: true, ...patch }),
        });
        t.requests.at(-1)!.onEvent({ type: "done" });
        t.ends.at(-1)!({ _tag: "Success" });
      };
      void t.talk.ask("Which one of the", first, vi.fn());
      ignored({});
      void t.talk.ask("two is older?", next(2_800), vi.fn());
      expect(t.requests[1]!.turn).toMatchObject({ continues: "Which one of the" });
      ignored({ aside: true });
      void t.talk.ask("Is anything blocked?", next(4_600), vi.fn());
      expect(t.requests[2]!.turn).not.toHaveProperty("continues");
    });

    it("tells the server how long the words took, when the device knows", () => {
      const t = setup();
      void t.talk.ask("What is waiting", first, vi.fn());
      expect(t.requests[0]!.timing).toMatchObject({ speechMs: 1_000 });
      void t.talk.ask("for me?", { endedAt: 0, transcriptAt: 300 }, vi.fn());
      expect(t.requests[1]!.timing).not.toHaveProperty("speechMs");
    });

    it("never joins a button, typed words or a yes that was replaced", () => {
      const t = setup();
      for (const [text, timing, options] of [
        ["Director, confirm", next(1_500), { tapped: "one" }],
        ["And the rest?", undefined, {}],
        ["repeat that", next(1_500), { unheard: true }],
      ] as const) {
        void t.talk.ask("What is waiting", first, vi.fn());
        t.cuts.at(-1)!("");
        void t.talk.ask(text, timing, vi.fn(), options);
        expect(t.requests.at(-1)!.turn).not.toHaveProperty("continues");
        t.cuts.at(-1)!("");
      }
      expect(t.requests.at(-1)!.turn.unheard).toBe(true);
    });
  });

  it("opens no confirmation for a reply that leaves out the question that waits", async () => {
    const t = setup();
    const readBack = vi.fn();
    void t.talk.ask("Pause the export", undefined, readBack);
    t.requests[0]!.onEvent(sentence(0, "Pause the export?"));
    t.requests[0]!.onEvent({
      type: "reply",
      reply: reply({ pending: true, pendingToken: "one" }),
    });
    t.cuts[0]!("Pause");
    void t.talk.ask("What does it do?", undefined, readBack);
    t.requests[1]!.onEvent(sentence(0, "It sends the albums."));
    t.requests[1]!.onEvent({
      type: "reply",
      reply: reply({ speech: "It sends the albums.", pending: true }),
    });
    t.requests[1]!.onEvent({ type: "done" });
    t.ends[1]!({ _tag: "Success" });
    await settled();
    t.finishes[0]!(true, "It sends the albums.");
    expect(readBack).not.toHaveBeenCalled();
  });

  it("opens a confirmation only after every word of the read-back was played", async () => {
    const t = setup();
    const readBack = vi.fn();
    const answer = t.talk.ask("Pause the export", undefined, readBack);
    t.requests[0]!.onEvent({ type: "reply", reply: reply({ pending: true }) });
    t.requests[0]!.onEvent(sentence(0, "Pause the export?"));
    expect((await answer)?.pending).toBe(true);
    t.requests[0]!.onEvent({ type: "done" });
    t.ends[0]!({ _tag: "Success" });
    await settled();
    expect(readBack).not.toHaveBeenCalled();
    t.finishes[0]!(true, "Pause the export?");
    expect(readBack).toHaveBeenCalledOnce();
    void t.talk.ask("Yes", undefined, vi.fn());
    expect(t.requests[1]!.turn).not.toHaveProperty("heard");
  });

  it("shows a question whole at once, and tells the server which one its button answered", async () => {
    const t = setup();
    const question = reply({
      pending: true,
      pendingToken: "token-1",
      speech: "That forgets 2 notes. Forget them?",
      unspoken: "Monday: The album is ready",
    });
    const whole = "That forgets 2 notes. Forget them?\nMonday: The album is ready";
    void t.talk.ask("Forget the album", undefined, vi.fn());
    t.requests[0]!.onEvent(sentence(0, "That forgets 2 notes."));
    expect(t.onSaid).not.toHaveBeenCalled();
    t.requests[0]!.onEvent({ type: "reply", reply: question });
    expect(t.onSaid.mock.calls).toEqual([[whole, question]]);

    // Tapped before it was read out: no part of it counts as heard, and it is not shown again.
    t.cuts[0]!("That forgets");
    void t.talk.ask("Director, confirm", undefined, vi.fn(), { tapped: "token-1" });
    expect(t.requests[1]!.turn).toMatchObject({ text: "Director, confirm", tapped: "token-1" });
    expect(t.requests[1]!.turn).not.toHaveProperty("heard");
    expect(t.onSaid).toHaveBeenCalledTimes(1);

    void t.talk.ask("Director, confirm", undefined, vi.fn());
    expect(t.requests[2]!.turn).not.toHaveProperty("tapped");
  });

  it("never opens a confirmation when the stream broke off before the whole question", async () => {
    const t = setup();
    const readBack = vi.fn();
    void t.talk.ask("Pause the export", undefined, readBack);
    t.requests[0]!.onEvent({ type: "reply", reply: reply({ pending: true }) });
    t.requests[0]!.onEvent(sentence(0, "Pause the export?"));
    t.ends[0]!({ _tag: "Failure" });
    await settled();
    t.finishes[0]!(true, "Pause the export?");
    expect(readBack).not.toHaveBeenCalled();
  });

  it("tells the next turn what was heard when a voice failed", async () => {
    const t = setup();
    void t.talk.ask("What needs me?", undefined, vi.fn());
    const speak = (turn: number) => {
      t.requests[turn]!.onEvent({ type: "reply", reply: reply() });
      t.requests[turn]!.onEvent(sentence(0, "Two items need you."));
      t.requests[turn]!.onEvent({ type: "spoken", index: 0, spoken: false });
      t.requests[turn]!.onEvent({ type: "done" });
      t.ends[turn]!({ _tag: "Success" });
      return settled();
    };
    await speak(0);
    t.finishes[0]!(false, "Two items");
    expect(t.onSaid).toHaveBeenLastCalledWith("Two items need you.", expect.anything());
    expect(t.onHeard).toHaveBeenCalledExactlyOnceWith("Two items…");
    void t.talk.ask("Which?", undefined, vi.fn());
    expect(t.requests[1]!.turn.heard).toBe("Two items");

    // The device read all of it in place of the server's voice, which the server cannot know.
    await speak(1);
    t.finishes[1]!(true, "Two items need you.");
    void t.talk.ask("Go on", undefined, vi.fn());
    expect(t.requests[2]!.turn.heard).toBe("Two items need you.");
  });

  it("ends a turn whose stream goes quiet, and stops the server", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      const answer = t.talk.ask("What needs me?", undefined, vi.fn());
      await vi.advanceTimersByTimeAsync(30_000);
      t.requests[0]!.onEvent(sentence(0, "One second.", true));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(t.onSaid).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await answer).toBeNull();
      expect(t.requests[0]!.signal.aborted).toBe(true);
      expect(t.onSaid.mock.calls[0]![0]).toMatch(/^I could not reach the board/);
      expect(t.finishes).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["cut off", (t: ReturnType<typeof setup>) => t.cuts[0]!("Pause the")],
    ["partly silent", (t: ReturnType<typeof setup>) => t.finishes[0]!(false, "Pause the")],
  ])("never opens a confirmation whose read-back was %s", async (_name, end) => {
    const t = setup();
    const readBack = vi.fn();
    void t.talk.ask("Pause the export", undefined, readBack);
    t.requests[0]!.onEvent({ type: "reply", reply: reply({ pending: true }) });
    t.requests[0]!.onEvent(sentence(0, "Pause the export?"));
    t.requests[0]!.onEvent({ type: "done" });
    t.ends[0]!({ _tag: "Success" });
    await settled();
    end(t);
    t.finishes[0]!(true, "Pause the export?");
    expect(readBack.mock.calls.length).toBe(0);
  });

  it("says so when the board cannot be reached, and leaves presence sounds off the screen", async () => {
    const t = setup();
    const lost = t.talk.ask("What needs me?", undefined, vi.fn());
    t.requests[0]!.onEvent(sentence(0, "One second.", true));
    t.ends[0]!({ _tag: "Failure" });
    expect(await lost).toBeNull();
    expect(t.onSaid.mock.calls[0]![0]).toMatch(/^I could not reach the board/);
  });

  describe("after a dropped connection", () => {
    const turnId = "turn-0001";
    const drop = { _tag: "Failure" } as const;
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("sends the same turn again under its own name, and goes on as if nothing happened", async () => {
      const t = setup();
      const readBack = vi.fn();
      const asked = t.talk.ask("Pause the export", undefined, readBack, { turnId });
      expect(t.requests[0]!.turn).toMatchObject({ turnId });
      expect(t.requests[0]!.turn).not.toHaveProperty("againAfterMs");
      t.ends[0]!(drop);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.onReconnecting.mock.calls).toEqual([[true]]);
      await vi.advanceTimersByTimeAsync(500);
      expect(t.requests[1]!.turn).toMatchObject({
        text: "Pause the export",
        turnId,
        againAfterMs: 500,
      });
      t.requests[1]!.onEvent({ type: "reply", reply: reply({ pending: true }) });
      expect(t.onReconnecting.mock.calls).toEqual([[true], [false]]);
      expect(await asked).toMatchObject({ pending: true });
      t.requests[1]!.onEvent(sentence(0, "Pause the export?"));
      t.requests[1]!.onEvent({ type: "spoken", index: 0, spoken: true });
      t.requests[1]!.onEvent({ type: "done" });
      t.ends[1]!({ _tag: "Success" });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.onSaid.mock.calls.map(([text]) => text)).toEqual(["Pause the export?"]);
      t.finishes[0]!(true, "Pause the export?");
      expect(readBack).toHaveBeenCalledOnce();
    });

    it("says a sentence that broke off again, and none that was already said", async () => {
      const t = setup();
      void t.talk.ask("What needs me?", undefined, vi.fn(), { turnId });
      const [first] = t.requests;
      first!.onEvent(sentence(0, "Two things."));
      first!.onEvent({ type: "spoken", index: 0, spoken: true });
      first!.onEvent(sentence(1, "The export waits."));
      // The server went away in the middle of it, which looks like an ordinary end.
      t.ends[0]!({ _tag: "Success" });
      await vi.advanceTimersByTimeAsync(500);
      const [, second] = t.requests;
      second!.onEvent({ type: "reply", reply: reply() });
      second!.onEvent(sentence(0, "Two things."));
      second!.onEvent({
        type: "audio",
        index: 0,
        audioBase64: "AA==",
        sampleRate: 24000,
        mimeType: "audio/pcm",
      });
      second!.onEvent({ type: "spoken", index: 0, spoken: true });
      expect(t.voice.audio).not.toHaveBeenCalled();
      second!.onEvent(sentence(1, "The export waits."));
      second!.onEvent({
        type: "audio",
        index: 1,
        audioBase64: "AA==",
        sampleRate: 24000,
        mimeType: "audio/pcm",
      });
      second!.onEvent({ type: "done" });
      t.ends[1]!({ _tag: "Success" });
      await vi.advanceTimersByTimeAsync(0);
      expect(t.voice.sentence.mock.calls).toEqual([
        [0, "Two things.", false],
        [1, "The export waits.", false],
        [1, "", true],
        [3, "The export waits.", false],
      ]);
      expect(t.voice.audio.mock.calls).toEqual([[3, "AA==", 24000]]);
      expect(t.onSaid.mock.calls[0]![0]).toBe("Two things. The export waits.");
    });

    it("gives the usual message once half a minute of tries came to nothing", async () => {
      const t = setup();
      const asked = t.talk.ask("What needs me?", undefined, vi.fn(), { turnId });
      const dropAll = () => t.ends.splice(0).forEach((end) => end(drop));
      for (let second = 0; second < 25; second++) {
        dropAll();
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(t.onSaid).not.toHaveBeenCalled();
      for (let second = 0; second < 10; second++) {
        dropAll();
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(await asked).toBeNull();
      expect(t.onSaid.mock.calls[0]![0]).toMatch(/^I could not reach the board/);
      expect(t.onReconnecting).toHaveBeenLastCalledWith(false);
      expect(new Set(t.requests.map(({ turn }) => turn.turnId))).toEqual(new Set([turnId]));
      const tries = t.requests.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.requests).toHaveLength(tries);
    });

    it("stops at once when the call hangs up or the person talks on", async () => {
      const t = setup();
      const asked = t.talk.ask("What needs me?", undefined, vi.fn(), { turnId });
      t.ends[0]!(drop);
      await vi.advanceTimersByTimeAsync(0);
      t.cuts[0]!("");
      expect(await asked).toBeNull();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.requests).toHaveLength(1);
      expect(t.onReconnecting).toHaveBeenLastCalledWith(false);
      expect(t.onSaid.mock.calls.flat().join("")).not.toMatch(/could not reach/);
    });

    it("does not ask again when refused, or once the answer is known", async () => {
      const refused = setup();
      const asked = refused.talk.ask("Hello", undefined, vi.fn(), { turnId });
      refused.requests[0]!.onEvent({ type: "failed", reason: "disabled" });
      refused.ends[0]!({ _tag: "Success" });
      expect(await asked).toBeNull();

      const known = setup();
      void known.talk.ask("Hello", undefined, vi.fn(), { turnId });
      known.requests[0]!.onEvent({ type: "reply", reply: reply({ speech: "Paused. All good." }) });
      known.requests[0]!.onEvent(sentence(0, "Paused."));
      known.ends[0]!(drop);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(known.onSaid.mock.calls[0]![0]).toBe("Paused. All good.");
      for (const t of [refused, known]) {
        expect(t.requests).toHaveLength(1);
        expect(t.onReconnecting).not.toHaveBeenCalled();
      }
    });
  });
});
