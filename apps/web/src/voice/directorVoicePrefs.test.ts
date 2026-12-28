// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_DIRECTOR_SPEECH_SPEED,
  DEFAULT_DIRECTOR_VOICE_ID,
  formatCallDuration,
  loadDirectorVoicePrefs,
  saveDirectorVoicePrefs,
  splitSpeechIntoChunks,
  splitDirectorSpeech,
} from "./directorVoicePrefs";

describe("directorVoicePrefs", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("loads defaults when localStorage is empty or corrupted", () => {
    expect(loadDirectorVoicePrefs()).toEqual({
      voiceId: DEFAULT_DIRECTOR_VOICE_ID,
      speechSpeed: DEFAULT_DIRECTOR_SPEECH_SPEED,
    });

    window.localStorage.setItem("cw:director-voice-prefs:v1", "{bad-json");
    expect(loadDirectorVoicePrefs()).toEqual({
      voiceId: DEFAULT_DIRECTOR_VOICE_ID,
      speechSpeed: DEFAULT_DIRECTOR_SPEECH_SPEED,
    });

    window.localStorage.setItem(
      "cw:director-voice-prefs:v1",
      JSON.stringify({ voiceId: "unknown_voice", speechSpeed: 99 }),
    );
    expect(loadDirectorVoicePrefs()).toEqual({
      voiceId: DEFAULT_DIRECTOR_VOICE_ID,
      speechSpeed: DEFAULT_DIRECTOR_SPEECH_SPEED,
    });
  });

  it("persists valid voice and speed preferences", () => {
    const next = {
      voiceId: "bm_george",
      speechSpeed: 1.15,
    };
    saveDirectorVoicePrefs(next);
    expect(loadDirectorVoicePrefs()).toEqual(next);
    // Saved by a version that still had two screens to choose from.
    window.localStorage.setItem(
      "cw:director-voice-prefs:v1",
      JSON.stringify({ ...next, displayMode: "ambient" }),
    );
    expect(loadDirectorVoicePrefs()).toEqual(next);
  });

  it("formats call duration cleanly", () => {
    expect(formatCallDuration(0)).toBe("0:00");
    expect(formatCallDuration(5)).toBe("0:05");
    expect(formatCallDuration(65)).toBe("1:05");
    expect(formatCallDuration(-10)).toBe("0:00");
  });

  it("streams short Director greetings separately and preserves whole phrases", () => {
    const reply = "Hi Sam! Dr. Smith billed $4.20 for v1.2. Want me to open it?";
    expect(splitDirectorSpeech(reply)).toEqual([
      "Hi Sam!",
      "Dr. Smith billed $4.20 for v1.2. Want me to open it?",
    ]);
    expect(splitSpeechIntoChunks(reply)).toEqual([reply]);
    const long =
      "Three tasks need attention, " +
      "including the pending production release ".repeat(10).trim() +
      ".";
    const chunks = splitDirectorSpeech(long);
    expect(chunks).toEqual([long]);
    expect(splitDirectorSpeech(" ")).toEqual([]);
  });

  it("splits long speech into natural sentence chunks while preserving decimals and abbreviations", () => {
    expect(splitSpeechIntoChunks("Two items are waiting on you.")).toEqual([
      "Two items are waiting on you.",
    ]);

    const longReply =
      "Good morning, Sam! You have two approvals waiting from Dr. Smith totaling $4.20 for v1.2 hosting. The mobile deploy finished cleanly on production. Want me to walk through them one by one?";
    const chunks = splitSpeechIntoChunks(longReply);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks[0]).toContain("Dr. Smith");
    expect(chunks[0]).toContain("$4.20");
    expect(chunks[0]).toContain("v1.2");
    expect(chunks.join(" ")).toBe(longReply);
  });
});
