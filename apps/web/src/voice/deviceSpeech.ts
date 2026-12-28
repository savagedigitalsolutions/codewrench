const installedVoice = (engine: SpeechSynthesis) =>
  engine.getVoices().find((item) => item.localService && /^en(?:[-_]|$)/i.test(item.lang));

/** This device can read answers aloud by itself. Some browsers list their voices a moment late. */
export async function hasDeviceVoice(waitMs = 1000) {
  if (typeof window === "undefined" || typeof SpeechSynthesisUtterance === "undefined")
    return false;
  const engine = window.speechSynthesis;
  if (!engine) return false;
  if (!engine.getVoices().length)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      engine.addEventListener?.(
        "voiceschanged",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  return installedVoice(engine) !== undefined;
}

/** Use an installed English voice only. The system default can be a network service. */
export function localReader() {
  if (typeof window === "undefined" || typeof SpeechSynthesisUtterance === "undefined") return null;
  const engine = window.speechSynthesis;
  if (!engine || engine.speaking || engine.pending || engine.paused) return null;
  const voice = installedVoice(engine);
  if (!voice) return null;
  return (text: string, speed: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) return resolve();
      const line = new SpeechSynthesisUtterance(text);
      line.voice = voice;
      line.lang = voice.lang;
      line.rate = speed;
      const complete = () => finish();
      const fail = () => finish(new Error("Device speech failed"));
      const finish = (error?: unknown) => {
        clearTimeout(watchdog);
        signal.removeEventListener("abort", stop);
        line.removeEventListener("end", complete);
        line.removeEventListener("error", fail);
        if (error) reject(error);
        else resolve();
      };
      const stop = () => {
        finish();
        engine.cancel();
      };
      // Some browser engines expose voices but never dispatch playback events.
      const watchdog = setTimeout(
        () => {
          finish(new Error("Device speech timed out"));
          engine.cancel();
        },
        Math.max(15000, text.length * 200),
      );
      signal.addEventListener("abort", stop, { once: true });
      line.addEventListener("end", complete);
      line.addEventListener("error", fail);
      try {
        engine.speak(line);
      } catch (error) {
        finish(error);
      }
    });
}
