import { createAudioPlayer, type AudioPlayer } from "expo-audio";
import { File, Paths } from "expo-file-system";
import * as Speech from "expo-speech";
import { AppState, Platform } from "react-native";

export function safeDeleteFile(uri: string | null | undefined) {
  if (!uri) return;
  try {
    new File(uri).delete();
  } catch {
    // Best-effort cleanup of temp audio clip.
  }
}

/** Resolves true only when the clip was played to its end. */
export async function playDirectorClip(
  audioBase64: string,
  length: number,
  signal: AbortSignal,
  onStart?: () => void,
  retainPlayer?: (release: () => void) => void,
) {
  if (signal.aborted) return false;
  const clip = new File(
    Paths.cache,
    `director-tts-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.wav`,
  );
  let player: AudioPlayer | undefined;
  try {
    clip.write(audioBase64, { encoding: "base64" });
    const active = createAudioPlayer(
      { uri: clip.uri },
      { updateInterval: 60, keepAudioSessionActive: Boolean(retainPlayer) },
    );
    player = active;
    return await new Promise<boolean>((resolve, reject) => {
      let subscription: { remove(): void } | undefined;
      let started = false;
      let settled = false;
      const finish = (failed: boolean, ended = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", interrupt);
        try {
          subscription?.remove();
        } catch {
          // The player may already have been released.
        }
        // Fall back only when nothing played. Never repeat a partial reply.
        if (failed && !started) reject(new Error("Voice playback failed."));
        else resolve(ended);
      };
      const interrupt = () => finish(false);
      let timer = setTimeout(() => finish(true), 1500);
      signal.addEventListener("abort", interrupt);
      try {
        subscription = active.addListener("playbackStatusUpdate", (status) => {
          if (settled) return;
          if (!started && (status.currentTime > 0 || status.didJustFinish)) {
            started = true;
            onStart?.();
            clearTimeout(timer);
            timer = setTimeout(interrupt, Math.max(4500, Math.min(45000, length * 140)));
          }
          if (status.didJustFinish) return finish(false, true);
          if (status.error || status.playbackState === "failed") finish(true);
        });
        active.play();
      } catch {
        finish(true);
      }
    });
  } finally {
    try {
      player?.pause();
    } catch {
      // Still release the player below.
    }
    const release = () => {
      try {
        player?.remove();
      } catch {
        // Already released.
      }
      safeDeleteFile(clip.uri);
    };
    if (retainPlayer && player) retainPlayer(release);
    else release();
  }
}

/**
 * Resolves true only when the text was read to its end. On iOS it pauses while the app is in the
 * background and goes on from there, unless this is a phone call.
 */
export async function speakDirectorOnDevice(
  text: string,
  speed: number,
  signal: AbortSignal,
  onStart?: () => void,
  device?: { language: string; voice: string | undefined },
  inPhoneCall = false,
) {
  if (signal.aborted) return false;
  return await new Promise<boolean>((resolve) => {
    let paused = false;
    const finish = (ended = false) => {
      clearTimeout(timer);
      subscription?.remove();
      signal.removeEventListener("abort", stop);
      resolve(ended);
    };
    const stop = () => {
      // Hold the shared audio session until native speech acknowledges the
      // stop or completes. A rejected stop is not evidence the speaker is quiet.
      signal.removeEventListener("abort", stop);
      if (paused) {
        paused = false;
        timer = watch();
      }
      void Speech.stop().then(
        () => finish(),
        () => {},
      );
    };
    // Some interruptions never deliver onStopped or onDone.
    const watch = () =>
      setTimeout(
        () => {
          if (!signal.aborted) stop();
          finish();
        },
        Math.max(5000, Math.min(90000, text.length * 150)),
      );
    let timer = watch();
    const subscription =
      Platform.OS === "ios" && !inPhoneCall
        ? AppState.addEventListener("change", (state) => {
            if (state === "background" && !paused && !signal.aborted) {
              paused = true;
              clearTimeout(timer);
              void Speech.pause().catch(() => {});
            } else if (state === "active" && paused) {
              paused = false;
              timer = watch();
              void Speech.resume().catch(() => {});
            }
          })
        : undefined;
    signal.addEventListener("abort", stop);
    try {
      Speech.speak(text, {
        ...(device ? { language: device.language } : {}),
        ...(device?.voice ? { voice: device.voice } : {}),
        rate: Math.min(1.3, Math.max(0.8, speed)),
        useApplicationAudioSession: true,
        ...(onStart ? { onStart } : {}),
        onDone: () => finish(true),
        onStopped: () => finish(),
        onError: () => finish(),
      });
    } catch {
      finish();
    }
  });
}
