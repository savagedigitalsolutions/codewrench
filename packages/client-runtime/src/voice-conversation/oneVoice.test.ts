import type { VoiceTurnEndAnswer } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { asksToStop, mayCutIn } from "./oneVoice.ts";

const answer = (more: Partial<VoiceTurnEndAnswer>): VoiceTurnEndAnswer => ({
  text: "What needs me?",
  scored: true,
  complete: true,
  silenceMs: 350,
  ...more,
});
const short = { ms: 400, someoneElse: false };
const long = { ms: 2_100, someoneElse: false };

describe("who may stop the Director", () => {
  it("is the enrolled person, once that is clear", () => {
    expect(mayCutIn(answer({ speaker: "owner", clear: true }), short)).toBe("yes");
    expect(mayCutIn(answer({ speaker: "owner", clear: false }), long)).toBe("wait");
  });

  it("is never someone else, unless all they say is stop", () => {
    expect(mayCutIn(answer({ speaker: "other", text: "" }), long)).toBe("no");
    expect(mayCutIn(answer({ speaker: "none", text: "" }), long)).toBe("no");
    expect(mayCutIn(answer({ speaker: "other", text: "Delete it." }), long)).toBe("no");
    expect(mayCutIn(answer({ speaker: "other", text: "", stop: true }), short)).toBe("yes");
  });

  it("is a voice nobody can place, after a while, unless someone else was heard", () => {
    expect(mayCutIn(answer({ speaker: "unsure" }), short)).toBe("wait");
    expect(mayCutIn(answer({ speaker: "unsure" }), long)).toBe("yes");
    expect(mayCutIn(answer({ speaker: "unsure" }), { ...long, someoneElse: true })).toBe("wait");
  });

  it("is anyone who only says stop, and anyone while voices can't be checked", () => {
    expect(mayCutIn(answer({ speaker: "unsure", text: "Stop." }), short)).toBe("yes");
    expect(mayCutIn(answer({}), short)).toBe("yes");
    expect(mayCutIn(answer({ speaker: "unchecked" }), short)).toBe("yes");
    expect(mayCutIn(null, short)).toBe("yes");
  });

  it("knows a request to stop from a sentence that holds one", () => {
    for (const text of [
      "Stop.",
      "stop it",
      "Hey Director, stop!",
      "Okay, hold on.",
      "Wait",
      "Director, stop.",
      "Never mind.",
      "Wait a second.",
      "Stop, stop.",
    ])
      expect(asksToStop(text), text).toBe(true);
    for (const text of ["Stop the deploy", "Wait for Robin", "Pause it?", "Don't stop", ""])
      expect(asksToStop(text), text).toBe(false);
  });
});
