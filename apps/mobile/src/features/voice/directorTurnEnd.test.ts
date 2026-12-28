import { expect, it, vi } from "vite-plus/test";

import { createTurnEnd } from "./directorTurnEnd";

const audio = { audioBase64: "AAAA", sampleRate: 16_000 };
const answer = { text: "Who owns it?", scored: true, complete: true, silenceMs: 350 };
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

it("asks once per pause and drops an answer once more was said", async () => {
  const ask = vi.fn(async () => answer);
  const turn = createTurnEnd({ startedAt: 0, snapshot: async () => audio, ask });
  turn.check(1_000, null);
  turn.check(1_200, 1_000);
  expect(ask).not.toHaveBeenCalled();
  turn.check(1_250, 1_000);
  await settle();
  turn.check(1_300, 1_000);
  await settle();
  expect(ask).toHaveBeenCalledExactlyOnceWith(audio);
  expect(turn.pauseMs(1_000)).toBe(350);
  expect(turn.text(1_000)).toBe("Who owns it?");

  expect(turn.pauseMs(1_500)).toBeUndefined();
  expect(turn.text(1_500)).toBe("");
});

it("leaves the timer alone without a score, a snapshot or an answer", async () => {
  const pause = async (input: Partial<Parameters<typeof createTurnEnd>[0]>) => {
    const turn = createTurnEnd({
      startedAt: 0,
      snapshot: async () => audio,
      ask: async () => answer,
      ...input,
    });
    turn.check(1_300, 1_000);
    await settle();
    return turn.pauseMs(1_000);
  };
  expect(await pause({})).toBe(350);
  expect(await pause({ ask: async () => ({ ...answer, scored: false }) })).toBeUndefined();
  expect(await pause({ ask: async () => null })).toBeUndefined();
  expect(await pause({ ask: async () => Promise.reject(new Error("offline")) })).toBeUndefined();
  expect(await pause({ snapshot: async () => null })).toBeUndefined();
});

it("never takes the words of a turn longer than what the phone still has", async () => {
  const turn = createTurnEnd({
    startedAt: 0,
    snapshot: async () => audio,
    ask: async () => answer,
  });
  turn.check(9_300, 9_000);
  await settle();
  expect(turn.pauseMs(9_000)).toBe(350);
  expect(turn.text(9_000)).toBe("");
});

it("ends the enrolled person's turn while others go on talking", async () => {
  const heard = { ...answer, speaker: "owner" as const };
  const talking = async (said: object, more: object = {}) => {
    const ask = vi.fn(async () => ({ ...heard, ...said }));
    const turn = createTurnEnd({
      startedAt: 0,
      snapshot: async () => audio,
      ask,
      locked: () => true,
      ...more,
    });
    // Never a pause: every sample is loud.
    for (let now = 100; now <= 3_000; now += 100) {
      turn.check(now, now);
      await settle();
    }
    return { turn, asked: ask.mock.calls.length };
  };
  const done = await talking({ quietMs: 900 });
  expect(done.turn.over).toBe(true);
  expect(done.turn.text(3_000)).toBe("Who owns it?");
  expect(done.asked).toBe(3);

  expect((await talking({ quietMs: 200 })).turn.over).toBe(false);
  expect((await talking({})).turn.over).toBe(false);
  expect((await talking({ quietMs: 900, text: " " })).turn.over).toBe(false);
  expect((await talking({ quietMs: 900, speaker: "other" })).turn.over).toBe(false);
  // Something waits for a yes or no: nothing may hurry it.
  expect((await talking({ quietMs: 900 }, { leastSilenceMs: 1_050 })).turn.over).toBe(false);
  expect((await talking({ quietMs: 900 }, { locked: () => false })).asked).toBe(0);
});

it("asks again at a pause that began while it was asking", async () => {
  const ask = vi.fn(async () => answer);
  const turn = createTurnEnd({
    startedAt: 0,
    snapshot: async () => audio,
    ask,
    locked: () => true,
  });
  turn.check(1_000, 1_000);
  await settle();
  expect(turn.pauseMs(1_000)).toBeUndefined();
  expect(turn.text(1_000)).toBe("");
  turn.check(1_300, 1_000);
  await settle();
  expect(ask).toHaveBeenCalledTimes(2);
  expect(turn.pauseMs(1_000)).toBe(350);
});

it("tells of a stranger's stop, and never passes on a stranger's words", async () => {
  const after = async (said: object) => {
    const turn = createTurnEnd({
      startedAt: 0,
      snapshot: async () => audio,
      ask: async () => ({ ...answer, ...said }),
    });
    turn.check(1_300, 1_000);
    await settle();
    return { stopped: turn.stopped, text: turn.text(1_000) };
  };
  expect(await after({ text: "", speaker: "other", stop: true })).toEqual({
    stopped: true,
    text: "",
  });
  expect(await after({})).toEqual({ stopped: false, text: "Who owns it?" });
  // Two looks at the same voice can disagree. Then the words are not the enrolled person's.
  expect(await after({ speaker: "other", quietMs: 400 })).toEqual({ stopped: false, text: "" });
  expect(await after({ speaker: "owner", quietMs: 100 })).toMatchObject({ text: "Who owns it?" });
});
