import { describe, expect, it, vi } from "vite-plus/test";
import { parsePcmSampleRate, type ElevenAudio } from "./elevenAudio";
import {
  DEFAULT_GEMINI_LIVE_MODEL,
  buildGeminiLiveAudioChunkMessage,
  buildGeminiLiveClientTextMessage,
  buildGeminiLiveSetupMessage,
  createGeminiLiveConnection,
  parseGeminiLiveServerMessage,
} from "./geminiLiveConnection";
import type { VoiceConnectionState } from "./liveConnection";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  sent: string[] = [];
  closed = false;
  private listeners = new Map<string, Array<(event: { data?: string }) => void>>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: { data?: string }) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  emit(type: string, event: { data?: string } = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

describe("geminiLiveConnection", () => {
  it("builds setup, audio chunk, and client text messages for Gemini Live API", () => {
    const setup = buildGeminiLiveSetupMessage({
      model: DEFAULT_GEMINI_LIVE_MODEL,
      agentName: "CodeWrench Director",
      target: "director",
    });
    expect(setup.setup.model).toBe(DEFAULT_GEMINI_LIVE_MODEL);
    expect(setup.setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
    expect(setup.setup.systemInstruction.parts[0]?.text).toContain("approve/decline");

    const audio = buildGeminiLiveAudioChunkMessage("AAAA", 16000);
    expect(audio.realtimeInput.mediaChunks[0]).toEqual({
      mimeType: "audio/pcm;rate=16000",
      data: "AAAA",
    });

    const text = buildGeminiLiveClientTextMessage("Approve test run?", true);
    expect(text.clientContent.turns[0]?.parts[0]?.text).toBe("Approve test run?");
    expect(text.clientContent.turnComplete).toBe(true);
  });

  it("parses setupComplete, transcripts, audio chunks, and barge-in interruptions", () => {
    expect(parseGeminiLiveServerMessage(JSON.stringify({ setupComplete: {} }))).toEqual([
      { type: "setup_complete" },
    ]);

    const events = parseGeminiLiveServerMessage(
      JSON.stringify({
        serverContent: {
          interrupted: true,
          inputTranscription: { text: "Approve it" },
          outputTranscription: { text: "Approved." },
          modelTurn: {
            parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "BBBB" } }],
          },
          turnComplete: true,
        },
      }),
    );

    expect(events).toEqual([
      { type: "interrupted" },
      { type: "input_transcript", text: "Approve it" },
      { type: "output_transcript", text: "Approved." },
      { type: "audio_chunk", audioBase64: "BBBB", mimeType: "audio/pcm;rate=24000" },
      { type: "turn_complete" },
    ]);

    expect(parsePcmSampleRate("audio/pcm;rate=16000")).toBe(16000);
    expect(parsePcmSampleRate("audio/pcm;rate=24000")).toBe(24000);
    expect(parsePcmSampleRate("audio/pcm", 24000)).toBe(24000);
  });

  it("wires microphone PCM capture, audio playback, mute, barge-in interrupt, and disposal", async () => {
    FakeWebSocket.instances = [];
    const micChunks: { emit: (base64: string) => void } = { emit: () => {} };
    const fakeAudio: ElevenAudio = {
      start: vi.fn(async (onChunk) => {
        micChunks.emit = onChunk;
      }),
      play: vi.fn(),
      interrupt: vi.fn(),
      mute: vi.fn(),
      resume: vi.fn(async () => {}),
      dispose: vi.fn(),
    };
    const states: VoiceConnectionState[] = [];
    const onAudioChunk = vi.fn();
    const onInterrupted = vi.fn();

    const conn = createGeminiLiveConnection({
      agentName: "CodeWrench Director",
      target: "director",
      fetchToken: async () => ({ token: "ephemeral-token" }),
      onState: (s) => states.push(s),
      onAudioChunk,
      onInterrupted,
      WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
      audio: () => fakeAudio,
    });

    await conn.start();
    const ws = FakeWebSocket.instances[0]!;
    expect(ws.url).toContain("access_token=ephemeral-token");

    ws.emit("open");
    expect(ws.sent).toHaveLength(1);
    expect(JSON.parse(ws.sent[0]!)).toHaveProperty("setup");

    ws.emit("message", { data: JSON.stringify({ setupComplete: {} }) });
    expect(fakeAudio.start).toHaveBeenCalledOnce();
    expect(states.at(-1)?.phase).toBe("connected");

    // Outbound mic chunk is sent as 16kHz PCM realtimeInput.
    micChunks.emit("AQID");
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({
      realtimeInput: {
        mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: "AQID" }],
      },
    });

    // Muting silences mic hardware and suppresses outbound PCM frames.
    conn.mute(true);
    expect(fakeAudio.mute).toHaveBeenCalledWith(true);
    const sentBeforeMutedChunk = ws.sent.length;
    micChunks.emit("BAUG");
    expect(ws.sent.length).toBe(sentBeforeMutedChunk);

    // Incoming Gemini audio plays at the declared PCM sample rate.
    ws.emit("message", {
      data: JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "BBBB" } }],
          },
        },
      }),
    });
    expect(fakeAudio.play).toHaveBeenCalledWith("BBBB", 24000);
    expect(onAudioChunk).toHaveBeenCalledWith("BBBB", "audio/pcm;rate=24000");

    // Barge-in interrupts playback immediately.
    ws.emit("message", {
      data: JSON.stringify({ serverContent: { interrupted: true } }),
    });
    expect(fakeAudio.interrupt).toHaveBeenCalledOnce();
    expect(onInterrupted).toHaveBeenCalledOnce();

    await conn.resumeAudio();
    expect(fakeAudio.resume).toHaveBeenCalledOnce();

    conn.end();
    expect(fakeAudio.dispose).toHaveBeenCalledOnce();
    expect(ws.closed).toBe(true);
  });
});
