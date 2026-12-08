type DurationProbe = Pick<
  HTMLAudioElement,
  | "src"
  | "preload"
  | "muted"
  | "currentTime"
  | "duration"
  | "readyState"
  | "addEventListener"
  | "removeEventListener"
  | "removeAttribute"
  | "pause"
  | "load"
>;

/** MediaRecorder WebM may omit duration metadata. Seek a separate decoder to EOF
 * so probing cannot change the visible player's position, playback or resume data.
 * The browser handles media/range requests; no file fetch or in-memory PCM decode.
 */
export function discoverMediaDuration(
  src: string,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    createAudio?: () => DurationProbe;
  } = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new DOMException("Duration discovery canceled", "AbortError"));
      return;
    }
    const audio = (options.createAudio ?? (() => new Audio()))();
    const seekTarget = 1e101;
    let sought = false;
    let settled = false;
    const timeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.min(5000, Math.max(1, options.timeoutMs!))
      : 5000;
    const finish = (duration: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      for (const name of ["loadedmetadata", "durationchange", "timeupdate", "seeked"])
        audio.removeEventListener(name, inspect);
      audio.removeEventListener("error", failed);
      // Release network/decoder resources even when a browser rejects a media operation.
      try {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      } catch {
        // The original probe result remains authoritative after disposal.
      }
      if (duration !== null) resolve(duration);
      else
        reject(error ?? new Error("Voice message duration is unavailable. You can still play it."));
    };
    const abort = () => finish(null, new DOMException("Duration discovery canceled", "AbortError"));
    const failed = () =>
      finish(
        null,
        new Error("Voice message duration could not be read. You can still try playing it."),
      );
    const inspect = () => {
      if (settled) return;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        finish(audio.duration);
        return;
      }
      // A seek can clamp to the buffered range, so currentTime alone is not
      // proof of EOF. Only accept a finite duration reported by the decoder.
      if (!sought && audio.readyState >= 1) {
        sought = true;
        try {
          audio.currentTime = seekTarget;
        } catch (cause) {
          finish(null, cause instanceof Error ? cause : new Error(String(cause)));
        }
      }
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    for (const name of ["loadedmetadata", "durationchange", "timeupdate", "seeked"])
      audio.addEventListener(name, inspect);
    audio.addEventListener("error", failed);
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      audio.muted = true;
      audio.preload = "metadata";
      audio.src = src;
      audio.load();
      inspect();
    } catch (cause) {
      finish(null, cause instanceof Error ? cause : new Error(String(cause)));
    }
  });
}
