import { createDebugLogger } from "../../lib/debugLog";

const logger = createDebugLogger("director-timing");

const recent: string[] = [];

export function formatDirectorTimingReport() {
  return recent.length ? ["\n\nDirector Playback (Newest First)", ...recent].join("\n") : "";
}

export function measureDirectorTurn(
  lastVoice: number,
  capture: "stream" | "interruption" | "clip",
  startedAt?: number,
  /** Told once how long after the last voice the answer's sound started. */
  onPlaying?: (totalMs: number) => void,
  /** Said over something the Director was saying. */
  overReply = false,
) {
  const stopped = Date.now();
  let recognized = stopped;
  let replied = stopped;
  let reported = false;
  let streamed = false;
  return {
    overReply,
    speech: () => ({ startedAt, endedAt: lastVoice, transcriptAt: recognized }),
    recognized(streamResult: boolean) {
      recognized = Date.now();
      streamed = streamResult;
    },
    replied() {
      replied = Date.now();
    },
    playing(output: "clip" | "device") {
      if (reported) return;
      reported = true;
      const playing = Date.now();
      // Only durations and path labels. No call IDs, transcript, or work data.
      const data = {
        capture,
        output,
        streamed,
        silenceMs: stopped - lastVoice,
        recognitionMs: recognized - stopped,
        directorMs: replied - recognized,
        playbackMs: playing - replied,
        totalMs: playing - lastVoice,
      };
      if (Object.values(data).some((v) => typeof v === "number" && v < 0)) return;
      logger.log("firstPlayback", data);
      onPlaying?.(data.totalMs);
      recent.unshift(
        `First Playback ${data.totalMs} ms (${capture}, ${streamed ? "live result" : "recorded result"}, ${output})` +
          ` — Silence ${data.silenceMs} ms, Recognition ${data.recognitionMs} ms, Director ${data.directorMs} ms, Playback ${data.playbackMs} ms`,
      );
      if (recent.length > 10) recent.pop();
    },
  };
}

export type DirectorTiming = ReturnType<typeof measureDirectorTurn>;
