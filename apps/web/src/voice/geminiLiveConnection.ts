import { createElevenAudio, parsePcmSampleRate, type ElevenAudio } from "./elevenAudio";
import type { VoiceConnectionState } from "./liveConnection";

export const DEFAULT_GEMINI_LIVE_MODEL = "models/gemini-2.5-flash-native-audio-preview-09-2025";

export interface GeminiLiveSetupOptions {
  readonly model: string;
  readonly agentName: string;
  readonly target: "thread" | "director";
  readonly voiceName?: string;
}

export interface GeminiLiveServerEvent {
  readonly type:
    | "setup_complete"
    | "audio_chunk"
    | "input_transcript"
    | "output_transcript"
    | "interrupted"
    | "turn_complete"
    | "unknown";
  readonly text?: string;
  readonly audioBase64?: string;
  readonly mimeType?: string;
}

export interface GeminiLiveConnectionOptions {
  readonly agentName: string;
  readonly target: "thread" | "director";
  readonly muted?: boolean;
  readonly fetchToken: () => Promise<{
    readonly token: string;
    readonly endpoint?: string | undefined;
    readonly model?: string | undefined;
  }>;
  readonly onState: (state: VoiceConnectionState) => void;
  readonly onUserTranscript?: (text: string) => void;
  readonly onAssistantTranscript?: (text: string) => void;
  readonly onAudioChunk?: (audioBase64: string, mimeType: string) => void;
  readonly onInterrupted?: () => void;
  readonly WebSocketImpl?: typeof WebSocket;
  readonly audio?: () => ElevenAudio;
}

export interface GeminiLiveConnectionHandle {
  readonly start: () => Promise<void>;
  readonly end: () => void;
  readonly dispose: () => void;
  readonly mute: (muted: boolean) => void;
  readonly append: (text: string, respond?: boolean) => void;
  readonly sendAudioPcmBase64: (pcmBase64: string, sampleRateHz?: number) => void;
  readonly resumeAudio: () => Promise<void>;
}

/**
 * Build the initial Gemini Live API `BidiGenerateContent` setup frame.
 */
export function buildGeminiLiveSetupMessage(options: GeminiLiveSetupOptions) {
  const safeName = options.agentName.replace(/[\r\n]/g, " ").trim() || "Assistant";
  const systemInstruction =
    options.target === "director"
      ? `You are the live voice of ${safeName}, the CodeWrench Director. Speak naturally and briefly. Delegate board status, pending approval questions, and spoken approve/decline requests to the backend. Always read back any change or approval and wait for the owner to say yes before confirming. Destructive commands, secrets, spending, and external sends are never approved by voice—direct the owner to screen.`
      : `You are the live conversational voice of the CodeWrench agent ${safeName}. Speak concisely and naturally. Relay user requests, follow-ups, and spoken approval intents to the backend agent. Never claim work succeeded or an approval was resolved until the backend confirms. Interrupting your speech does not cancel running tasks.`;

  return {
    setup: {
      model: options.model || DEFAULT_GEMINI_LIVE_MODEL,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: options.voiceName ?? "Aoede",
            },
          },
        },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      systemInstruction: {
        parts: [{ text: systemInstruction }],
      },
    },
  };
}

/**
 * Build a Gemini Live API `realtimeInput` PCM audio chunk message.
 */
export function buildGeminiLiveAudioChunkMessage(pcm16Base64: string, sampleRateHz = 16000) {
  return {
    realtimeInput: {
      mediaChunks: [
        {
          mimeType: `audio/pcm;rate=${sampleRateHz}`,
          data: pcm16Base64,
        },
      ],
    },
  };
}

/**
 * Build a Gemini Live API `clientContent` text turn message (used to inject
 * backend progress updates or spoken-approval readbacks into the live call).
 */
export function buildGeminiLiveClientTextMessage(text: string, turnComplete = true) {
  return {
    clientContent: {
      turns: [
        {
          role: "user",
          parts: [{ text }],
        },
      ],
      turnComplete,
    },
  };
}

/**
 * Parse one incoming JSON frame from the Gemini Live API WebSocket.
 */
export function parseGeminiLiveServerMessage(raw: string): ReadonlyArray<GeminiLiveServerEvent> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [{ type: "unknown" }];
  }
  if (!parsed || typeof parsed !== "object") {
    return [{ type: "unknown" }];
  }
  const obj = parsed as Record<string, unknown>;
  const events: GeminiLiveServerEvent[] = [];

  if ("setupComplete" in obj) {
    events.push({ type: "setup_complete" });
  }

  const serverContent = obj.serverContent as Record<string, unknown> | undefined;
  if (serverContent && typeof serverContent === "object") {
    if (serverContent.interrupted === true) {
      events.push({ type: "interrupted" });
    }
    const inputTr = serverContent.inputTranscription as { text?: unknown } | undefined;
    if (typeof inputTr?.text === "string" && inputTr.text.trim().length > 0) {
      events.push({ type: "input_transcript", text: inputTr.text });
    }
    const outputTr = serverContent.outputTranscription as { text?: unknown } | undefined;
    if (typeof outputTr?.text === "string" && outputTr.text.trim().length > 0) {
      events.push({ type: "output_transcript", text: outputTr.text });
    }
    const modelTurn = serverContent.modelTurn as
      | { parts?: Array<{ text?: unknown; inlineData?: { mimeType?: unknown; data?: unknown } }> }
      | undefined;
    if (Array.isArray(modelTurn?.parts)) {
      for (const part of modelTurn.parts) {
        if (
          part.inlineData &&
          typeof part.inlineData.data === "string" &&
          typeof part.inlineData.mimeType === "string"
        ) {
          events.push({
            type: "audio_chunk",
            audioBase64: part.inlineData.data,
            mimeType: part.inlineData.mimeType,
          });
        } else if (typeof part.text === "string" && part.text.trim().length > 0) {
          events.push({ type: "output_transcript", text: part.text });
        }
      }
    }
    if (serverContent.turnComplete === true) {
      events.push({ type: "turn_complete" });
    }
  }

  return events.length > 0 ? events : [{ type: "unknown" }];
}

/**
 * Create a browser WebSocket connection driver for Google's Gemini Live API,
 * complete with 16kHz PCM microphone capture and Web Audio PCM playback.
 */
export function createGeminiLiveConnection(
  options: GeminiLiveConnectionOptions,
): GeminiLiveConnectionHandle {
  let socket: WebSocket | null = null;
  let audio: ElevenAudio | null = null;
  let muted = options.muted ?? false;
  let closed = false;
  let startedAt = 0;
  let timer: ReturnType<typeof setInterval> | null = null;

  const emitState = (phase: VoiceConnectionState["phase"], message = "") => {
    const seconds = startedAt > 0 ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0;
    options.onState({ phase, message, seconds, muted });
  };

  const sendAudioPcmBase64 = (pcmBase64: string, sampleRateHz = 16000) => {
    if (muted || !socket || socket.readyState !== 1) return;
    socket.send(JSON.stringify(buildGeminiLiveAudioChunkMessage(pcmBase64, sampleRateHz)));
  };

  const cleanup = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (audio !== null) {
      try {
        audio.dispose();
      } catch {
        // Ignore audio disposal races.
      }
      audio = null;
    }
    if (socket !== null) {
      try {
        socket.close();
      } catch {
        // Ignore close races.
      }
      socket = null;
    }
  };

  return {
    start: async () => {
      closed = false;
      emitState("connecting", "Connecting to Gemini Live...");
      try {
        if (options.audio) {
          audio = options.audio();
        } else if (typeof AudioContext !== "undefined") {
          audio = createElevenAudio();
        }
        audio?.mute(muted);

        const { token, endpoint, model } = await options.fetchToken();
        if (closed) {
          cleanup();
          return;
        }
        const baseUrl =
          endpoint ??
          "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained";
        const separator = baseUrl.includes("?") ? "&" : "?";
        const wsUrl = `${baseUrl}${separator}access_token=${encodeURIComponent(token)}`;
        const WS = options.WebSocketImpl ?? WebSocket;
        const ws = new WS(wsUrl);
        socket = ws;

        ws.addEventListener("open", () => {
          if (closed) return;
          ws.send(
            JSON.stringify(
              buildGeminiLiveSetupMessage({
                model: model ?? DEFAULT_GEMINI_LIVE_MODEL,
                agentName: options.agentName,
                target: options.target,
              }),
            ),
          );
        });

        ws.addEventListener("message", (event) => {
          if (closed || typeof event.data !== "string") return;
          for (const parsed of parseGeminiLiveServerMessage(event.data)) {
            if (parsed.type === "setup_complete") {
              startedAt = Date.now();
              emitState("connected", "Connected to Gemini Live");
              timer = setInterval(() => emitState("connected", "Connected to Gemini Live"), 1000);
              if (audio) {
                void audio
                  .start((pcmBase64) => sendAudioPcmBase64(pcmBase64, 16000))
                  .catch((err) => {
                    if (closed) return;
                    closed = true;
                    cleanup();
                    emitState(
                      "error",
                      err instanceof Error ? err.message : "Could not start microphone capture.",
                    );
                  });
              }
            } else if (parsed.type === "input_transcript" && parsed.text) {
              options.onUserTranscript?.(parsed.text);
            } else if (parsed.type === "output_transcript" && parsed.text) {
              options.onAssistantTranscript?.(parsed.text);
            } else if (parsed.type === "audio_chunk" && parsed.audioBase64 && parsed.mimeType) {
              try {
                audio?.play(parsed.audioBase64, parsePcmSampleRate(parsed.mimeType));
              } catch {
                // Ignore malformed PCM chunk so the live session stays open.
              }
              options.onAudioChunk?.(parsed.audioBase64, parsed.mimeType);
            } else if (parsed.type === "interrupted") {
              audio?.interrupt();
              options.onInterrupted?.();
            }
          }
        });

        ws.addEventListener("close", () => {
          cleanup();
          if (!closed) {
            emitState("ended", "Gemini Live call ended.");
          }
        });

        ws.addEventListener("error", () => {
          cleanup();
          emitState("error", "Gemini Live connection failed.");
        });
      } catch (err) {
        cleanup();
        emitState(
          "error",
          err instanceof Error ? err.message : "Could not connect to Gemini Live.",
        );
      }
    },
    end: () => {
      closed = true;
      cleanup();
      emitState("ended", "");
    },
    dispose: () => {
      closed = true;
      cleanup();
      emitState("ended", "");
    },
    mute: (nextMuted: boolean) => {
      muted = nextMuted;
      audio?.mute(nextMuted);
      emitState(socket ? "connected" : "ended", socket ? "Connected to Gemini Live" : "");
    },
    append: (text: string, respond = false) => {
      if (!socket || socket.readyState !== 1) return;
      socket.send(JSON.stringify(buildGeminiLiveClientTextMessage(text, respond)));
    },
    sendAudioPcmBase64,
    resumeAudio: () => audio?.resume() ?? Promise.resolve(),
  };
}
