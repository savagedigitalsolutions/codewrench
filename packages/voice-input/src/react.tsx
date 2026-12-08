import { discoverMediaDuration } from "./media-duration.js";
import { forwardRef, useEffect, useId, useRef, useState, type ButtonHTMLAttributes } from "react";
import {
  claimVoicePlayback,
  playbackKey,
  playbackSpeeds,
  readPlaybackNumber,
  registerVoicePlayback,
  type PlaybackStorage,
} from "./playback.js";
export { pauseAllVoicePlayback } from "./playback.js";
export type { PlaybackStorage } from "./playback.js";
export type RecordingStatus = "dictating" | "recording" | "paused" | "reconnecting";
export interface RecordingStripProps {
  mode: "dictation" | "audio";
  status: RecordingStatus;
  elapsedMs: number;
  rms?: number;
  onStop: () => void;
  onCancel: () => void;
  onPause?: () => void;
  onResume?: () => void;
  disabled?: boolean;
  className?: string;
}
const statuses = {
  dictating: "Dictating",
  recording: "Recording",
  paused: "Paused",
  reconnecting: "Reconnecting",
};
const clamp = (n: number, min = 0, max = 1) =>
  Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : min;
function clock(seconds: number) {
  const value = Math.floor(clamp(seconds, 0, Number.MAX_SAFE_INTEGER));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}
export interface VoiceInputButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  state: "idle" | "starting" | "recording" | "transcribing" | "recoverable";
  /** Actual normalized microphone RMS; omitted or invalid samples display silence. */
  rms?: number;
  elapsedMs?: number;
}

// A fixed envelope scales only measured audio; silence never produces a fake waveform.
const inputBarEnvelope = [0.3, 0.5, 0.75, 0.45, 0.85, 1, 0.65, 0.9, 0.55, 0.75, 0.4, 0.25];

/** Controlled presentation only: the host owns capture, timing, labels and disabled state. */
export const VoiceInputButton = forwardRef<HTMLButtonElement, VoiceInputButtonProps>(
  function VoiceInputButton(
    { state, rms = 0, elapsedMs = 0, className, children, ...buttonProps },
    ref,
  ) {
    const recording = state === "recording";
    const busy = state === "starting" || state === "transcribing";
    const level = recording ? Math.sqrt(clamp(rms)) : 0;
    return (
      <button
        type="button"
        aria-busy={busy || undefined}
        {...buttonProps}
        ref={ref}
        className={`vi-input-button ${className ?? ""}`}
        data-state={state}
      >
        {children ?? (
          <>
            <span className="vi-input-icon" aria-hidden="true">
              <svg
                className="vi-input-mic"
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="9" y="2" width="6" height="12" rx="3" />
                <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3" />
              </svg>
              <span className="vi-input-stop" />
              <svg
                className="vi-input-busy"
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M6 3h12M6 21h12M7 3v4l10 10v4M17 3v4L7 17v4M9 7h6M9 18h6" />
              </svg>
            </span>
            <span className="vi-input-details" aria-hidden="true">
              <span className="vi-input-waveform">
                {inputBarEnvelope.map((weight, index) => (
                  <span
                    key={index}
                    style={{ transform: `scaleY(${(2 + 11 * level * weight) / 13})` }}
                  />
                ))}
              </span>
              <span className="vi-input-time">{clock(elapsedMs / 1000).padStart(5, "0")}</span>
            </span>
          </>
        )}
      </button>
    );
  },
);

function useMeter(value: number, active: boolean) {
  const latest = useRef(value);
  useEffect(() => {
    latest.current = value;
  }, [value]);
  const [level, setLevel] = useState(0);
  useEffect(() => {
    if (!active || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      setLevel(0);
      return;
    }
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer: ReturnType<typeof setInterval> | undefined;
    const update = () => {
      clearInterval(timer);
      setLevel(0);
      if (!media.matches) timer = setInterval(() => setLevel(clamp(latest.current)), 50);
    };
    update();
    media.addEventListener("change", update);
    return () => {
      clearInterval(timer);
      media.removeEventListener("change", update);
    };
  }, [active]);
  return level;
}
export function RecordingStrip(props: RecordingStripProps) {
  const level = useMeter(
    props.rms ?? 0,
    props.status === "recording" || props.status === "dictating",
  );
  return (
    <div className={`vi-root vi-strip ${props.className ?? ""}`} data-status={props.status}>
      <span className="vi-status" role="status">
        <span className="vi-dot" aria-hidden="true" />
        {statuses[props.status]}
      </span>
      <span className="vi-meter" aria-hidden="true">
        <span style={{ transform: `scaleX(${level})` }} />
      </span>
      <span className="vi-time" aria-label={`Elapsed ${clock(props.elapsedMs / 1000)}`}>
        {clock(props.elapsedMs / 1000)}
      </span>
      <div className="vi-actions">
        {props.mode === "audio" && (props.onPause || props.onResume) && (
          <button
            type="button"
            disabled={
              props.disabled ||
              props.status === "reconnecting" ||
              (props.status === "paused" ? !props.onResume : !props.onPause)
            }
            onClick={props.status === "paused" ? props.onResume : props.onPause}
          >
            {props.status === "paused" ? "Resume" : "Pause"}
          </button>
        )}
        <button type="button" className="vi-stop" disabled={props.disabled} onClick={props.onStop}>
          Stop
        </button>
        <button type="button" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
export interface VoiceMessagePlayerProps {
  src: string;
  messageId: string;
  accountId: string;
  deviceId: string;
  environmentId?: string;
  transcript?: string;
  peaks?: readonly number[];
  durationMs?: number;
  storage?: PlaybackStorage;
  onError?: (error: Error) => void;
  className?: string;
}
function defaultStorage(): PlaybackStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}
/** Identity-keyed inner player prevents one message's position leaking into another. */
export function VoiceMessagePlayer(props: VoiceMessagePlayerProps) {
  return (
    <Player
      key={playbackKey(
        props.accountId,
        props.environmentId ?? "",
        props.deviceId,
        props.messageId,
        props.src,
      )}
      {...props}
    />
  );
}
function Player(props: VoiceMessagePlayerProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const storage = props.storage ?? defaultStorage();
  const speedKey = playbackKey("speed", props.accountId);
  const resumeKey = playbackKey(
    "resume",
    props.accountId,
    props.environmentId ?? "",
    props.deviceId,
    props.messageId,
  );
  const [speed, setSpeed] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [duration, setDuration] = useState(clamp((props.durationMs ?? 0) / 1000, 0, Infinity));
  const [error, setError] = useState("");
  const [durationInfo, setDurationInfo] = useState("");
  const [expanded, setExpanded] = useState(false);
  const transcriptId = useId();
  const lastSaved = useRef(-Infinity);
  const durationProbe = useRef<AbortController | null>(null);
  const durationAttempted = useRef(false);
  const positionRestored = useRef(false);
  const onError = useRef(props.onError);
  useEffect(() => {
    onError.current = props.onError;
  }, [props.onError]);
  const report = (cause: unknown) => {
    const value = cause instanceof Error ? cause : new Error(String(cause));
    setError(value.message);
  };
  const reportPlaybackFailure = (cause: unknown) => {
    const value = cause instanceof Error ? cause : new Error(String(cause));
    setError(value.message);
    onError.current?.(value);
  };
  const persist = (key: string, value: number) => {
    try {
      storage?.setItem(key, String(value));
    } catch (cause) {
      report(cause);
    }
  };
  useEffect(() => {
    const audio = audioRef.current!;
    if (!audio.getAttribute("src")) audio.src = props.src;
    const saved = readPlaybackNumber(storage, speedKey, 1);
    const rate = playbackSpeeds.find((value) => value === saved) ?? 1;
    audio.playbackRate = rate;
    setSpeed(rate);
    const unregister = registerVoicePlayback(audio);
    return () => {
      unregister();
      try {
        storage?.setItem(resumeKey, String(audio.ended ? 0 : audio.currentTime));
      } catch {
        // A failed resume-position write during disposal does not make media unplayable.
      }
    };
  }, [storage, speedKey, resumeKey, props.src]);
  useEffect(() => {
    const knownDuration = (props.durationMs ?? 0) / 1000;
    if (Number.isFinite(knownDuration) && knownDuration > 0) {
      setDuration(knownDuration);
      setDurationInfo("");
      durationProbe.current?.abort();
    }
  }, [props.durationMs]);
  useEffect(() => {
    const audio = audioRef.current!;
    return () => {
      durationProbe.current?.abort();
      // StrictMode may run cleanup/setup before the first metadata event.
      durationAttempted.current = false;
      positionRestored.current = false;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    };
  }, []);
  const updateDuration = () => {
    const audio = audioRef.current!;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      setDuration(audio.duration);
      setDurationInfo("");
      durationProbe.current?.abort();
      return;
    }
    if (duration > 0 || durationAttempted.current || audio.readyState < 1) return;
    durationAttempted.current = true;
    const controller = new AbortController();
    durationProbe.current = controller;
    void discoverMediaDuration(props.src, { signal: controller.signal }).then(
      (value) => {
        if (!controller.signal.aborted) {
          setDuration(value);
          setDurationInfo("");
        }
      },
      () => {
        if (!controller.signal.aborted)
          setDurationInfo("Voice message duration is unavailable. You can still play it.");
      },
    );
  };
  const restorePosition = () => {
    if (positionRestored.current) return;
    positionRestored.current = true;
    const audio = audioRef.current!;
    // A metadata event arriving after Play must not rewind the user's playback.
    if (!audio.paused || audio.currentTime > 0) return;
    const known = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration;
    const saved = readPlaybackNumber(storage, resumeKey, 0);
    const position = known > 0 && saved >= known ? 0 : saved;
    try {
      if (position > 0) audio.currentTime = position;
      setElapsed(audio.currentTime);
    } catch (cause) {
      report(cause);
    }
  };
  const updatePosition = () => {
    const audio = audioRef.current!;
    setElapsed(audio.currentTime);
    const now = performance.now();
    if (now - lastSaved.current >= 1000) {
      lastSaved.current = now;
      persist(resumeKey, audio.currentTime);
    }
  };
  const toggle = async () => {
    const audio = audioRef.current!;
    setError("");
    if (!audio.paused) {
      audio.pause();
      return;
    }
    claimVoicePlayback(audio);
    // Another player may have changed the per-user speed since this one mounted.
    const saved = readPlaybackNumber(storage, speedKey, speed);
    const rate = playbackSpeeds.find((value) => value === saved) ?? 1;
    audio.playbackRate = rate;
    setSpeed(rate);
    try {
      await audio.play();
    } catch (cause) {
      reportPlaybackFailure(cause);
    }
  };
  return (
    <div className={`vi-root vi-player ${props.className ?? ""}`}>
      <audio
        ref={audioRef}
        src={props.src}
        preload="metadata"
        onPlay={() => {
          claimVoicePlayback(audioRef.current!);
          setPlaying(true);
        }}
        onPause={() => {
          setPlaying(false);
          persist(resumeKey, audioRef.current!.ended ? 0 : audioRef.current!.currentTime);
        }}
        onEnded={() => {
          setPlaying(false);
          setElapsed(0);
          persist(resumeKey, 0);
        }}
        onError={() => reportPlaybackFailure(new Error("This voice message could not be loaded."))}
        onLoadedMetadata={() => {
          restorePosition();
          updateDuration();
        }}
        onDurationChange={updateDuration}
        onTimeUpdate={updatePosition}
      />
      <div className="vi-player-row">
        <button
          type="button"
          aria-label={playing ? "Pause voice message" : "Play voice message"}
          onClick={() => void toggle()}
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <div className="vi-seek-group">
          {props.peaks && props.peaks.length > 0 ? (
            <div className="vi-peaks" aria-hidden="true">
              {downsamplePeaks(props.peaks).map((peak, i) => (
                <span key={i} style={{ transform: `scaleY(${Math.max(0.04, clamp(peak))})` }} />
              ))}
            </div>
          ) : (
            <div className="vi-progress" aria-hidden="true">
              <span style={{ transform: `scaleX(${duration ? clamp(elapsed / duration) : 0})` }} />
            </div>
          )}
          <input
            type="range"
            aria-label="Seek voice message"
            aria-valuetext={
              duration > 0 ? `${clock(elapsed)} of ${clock(duration)}` : "Duration unavailable"
            }
            min={0}
            max={duration || 1}
            step={0.1}
            value={clamp(elapsed, 0, duration || 1)}
            disabled={!duration}
            onChange={(event) => {
              const value = Number(event.currentTarget.value);
              positionRestored.current = true;
              try {
                audioRef.current!.currentTime = value;
                setElapsed(value);
                persist(resumeKey, value);
              } catch (cause) {
                report(cause);
              }
            }}
          />
        </div>
        <label className="vi-speed">
          <span className="vi-sr-only">Playback speed</span>
          <select
            value={speed}
            onChange={(event) => {
              const value = Number(event.currentTarget.value);
              setSpeed(value);
              audioRef.current!.playbackRate = value;
              persist(speedKey, value);
            }}
          >
            {playbackSpeeds.map((value) => (
              <option key={value} value={value}>
                {value}×
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="vi-player-meta">
        <span className="vi-time" aria-label="Elapsed time">
          {clock(elapsed)}
        </span>
        <span className="vi-time" aria-label="Remaining time">
          {duration > 0 ? `−${clock(duration - elapsed)}` : "—"}
        </span>
        {props.transcript && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={transcriptId}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "Hide transcript" : "Transcript"}
          </button>
        )}
      </div>
      {props.transcript && (
        <div id={transcriptId} className="vi-transcript" hidden={!expanded}>
          {props.transcript}
        </div>
      )}
      {durationInfo && (
        <div className="vi-info" role="status">
          {durationInfo}
        </div>
      )}
      {error && (
        <div className="vi-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
function downsamplePeaks(peaks: readonly number[]): number[] {
  const count = Math.min(peaks.length, 80);
  return Array.from({ length: count }, (_, i) => {
    let max = 0;
    for (
      let j = Math.floor((i * peaks.length) / count);
      j < Math.floor(((i + 1) * peaks.length) / count);
      j++
    )
      max = Math.max(max, clamp(peaks[j] ?? 0));
    return max;
  });
}
function PlayIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M8 5v14l11-7z" />
    </svg>
  );
}
function PauseIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M6 5h4v14H6zm8 0h4v14h-4z" />
    </svg>
  );
}
