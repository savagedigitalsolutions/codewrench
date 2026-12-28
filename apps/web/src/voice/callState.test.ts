import { describe, expect, it } from "vite-plus/test";
import { DEVICE_CANNOT_LISTEN } from "./callSpeech";
import { callView, explainCallProblem } from "./callState";

type Input = Parameters<typeof callView>[0];
const view = (input: Partial<Omit<Input, "state">> = {}, state: Partial<Input["state"]> = {}) =>
  callView({
    server: "connected",
    textOnly: false,
    thinking: false,
    awaitingYes: false,
    canInterrupt: true,
    canCancel: true,
    problem: null,
    ...input,
    state: { phase: "connected", message: "", muted: false, seconds: 0, ...state },
  });

describe("callView", () => {
  it("names each state and puts the light where the voice is", () => {
    const seen = [
      view({}, { phase: "connecting" }),
      view(),
      view({}, { userSpeaking: true }),
      view({}, { transcribing: true }),
      view({ thinking: true }),
      view({}, { speaking: true }),
      view({}, { muted: true }),
      view({ awaitingYes: true }),
      view({}, { phase: "ended" }),
    ].map((v) => [v.label, v.orb, v.light]);
    expect(seen).toEqual([
      ["Connecting", "connecting", "rest"],
      ["Listening", "listening", "bottom"],
      ["Hearing You", "listening", "bottom"],
      ["Thinking", "thinking", "rest"],
      ["Thinking", "thinking", "rest"],
      ["Speaking", "speaking", "top"],
      ["Muted", "muted", "off"],
      ["Waiting for Your Yes", "listening", "bottom"],
      ["Ready to Talk", "idle", "rest"],
    ]);
  });

  it("says that thinking can be called off, where it can", () => {
    expect(view({ thinking: true }).hint).toBe("Tap the orb to cancel");
    expect(view({ thinking: true, canCancel: false }).hint).toBe("");
    expect(view({ thinking: true }, { muted: true }).hint).toBe("You are muted");
  });

  it("shows a lost server over everything else", () => {
    for (const server of ["reconnecting", "offline", "error", "available"] as const)
      for (const state of [{}, { userSpeaking: true }, { speaking: true }, { muted: true }]) {
        const seen = view({ server, thinking: true, awaitingYes: true }, state);
        expect(seen).toMatchObject({ wrong: true, light: "off" });
        expect(seen.label).toMatch(/Reconnecting|Offline|Not Reachable/);
        expect(seen.hint).not.toBe("");
      }
  });

  it("says Reconnecting while words are being sent again, and only during a call", () => {
    const state = { reconnecting: true, transcribing: true };
    expect(view({ thinking: true }, state)).toEqual(view({ server: "reconnecting" }));
    expect(view({ server: "offline" }, state).label).toBe("You Are Offline");
    expect(view({}, { ...state, phase: "ended" }).label).toBe("Ready to Talk");
  });

  it("does not call an unknown connection a fault", () => {
    expect(view({ server: null }).label).toBe("Listening");
  });

  it("says what is missing before a call, and what to do when this Mac did not start listening", () => {
    const notReady = { label: "Almost Ready", hint: "Choose what answers your calls" };
    expect(view({ textOnly: true, notReady }, { phase: "ended" })).toMatchObject(notReady);
    expect(view({ textOnly: true }, { phase: "ended" }).label).toBe("Text Only");
    expect(explainCallProblem(DEVICE_CANNOT_LISTEN).title).toBe("This Mac Can’t Listen");
  });

  it("keeps a failed microphone on screen, but not over an answer that is coming", () => {
    const problem = explainCallProblem("Playback failed");
    expect(view({ problem, textOnly: true }).label).toBe("Sound Failed");
    expect(view({ problem, textOnly: true, thinking: true }).label).toBe("Thinking");
    expect(view({ textOnly: true }).label).toBe("Text Only");
  });
});

describe("explainCallProblem", () => {
  it("says what was lost without naming the part that failed", () => {
    expect(explainCallProblem("anything", true).title).toBe("Microphone Blocked");
    expect(explainCallProblem("Permission denied").title).toBe("Microphone Blocked");
    expect(explainCallProblem("Whisper STT returned 500").title).toBe("Hearing Failed");
    expect(explainCallProblem("Local TTS on port 8880 is down").title).toBe("Sound Failed");
    expect(explainCallProblem("Microphone unavailable").title).toBe("Microphone Not Working");
    for (const raw of ["Whisper STT returned 500", "Local TTS on port 8880 is down"])
      expect(explainCallProblem(raw).text).not.toMatch(/whisper|stt|tts|\d/i);
    expect(explainCallProblem("").text).toBe("The call was cut off. Call again to go on.");
  });
});
