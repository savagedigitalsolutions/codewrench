export const STREAMING_SAMPLE_RATE = 16_000;
const MAX_TURN_SAMPLES = 15 * STREAMING_SAMPLE_RATE;
const FIRST_PREVIEW_SAMPLES = Math.round(0.8 * STREAMING_SAMPLE_RATE);
const PREVIEW_STEP_SAMPLES = Math.round(0.64 * STREAMING_SAMPLE_RATE);
const ONSET_PEAK_THRESHOLD = 0.015;

export interface StreamingPreview {
  readonly kind: "partial";
  readonly text: string;
}

export type StreamingFinishResult =
  | { readonly kind: "silent" }
  | { readonly kind: "stale" }
  | { readonly kind: "empty" }
  | { readonly kind: "cancel"; readonly text: string }
  | {
      readonly kind: "final";
      readonly text: string;
      readonly target: string;
      readonly generation: number;
    };

export interface StreamingSpeechController {
  readonly selectDestination: (id: string | null) => number;
  readonly beginTurn: (options?: {
    readonly onPreview?: (preview: StreamingPreview) => void;
  }) => void;
  readonly push: (frame: Float32Array) => void;
  readonly cancel: () => void;
  readonly finish: () => Promise<StreamingFinishResult>;
  readonly state: () => {
    readonly target: string | null;
    readonly generation: number;
    readonly phase: "idle" | "listening" | "finishing" | "cancelled";
    readonly turn: number;
  };
}

/**
 * Filters out empty, oversized, punctuation-only, or looping Whisper preview hallucinations.
 * Previews are display-only and never reach a command handler or substitute for a final decode.
 */
export function isUsablePreview(raw: string): boolean {
  const text = raw.replace(/\s+/gu, " ").trim();
  if (!text || text.length > 80 || !/[\p{L}\p{N}]/u.test(text)) return false;
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length < 4) return true;
  if (new Set(words).size <= Math.ceil(words.length / 3)) return false;
  for (let i = 0; i <= words.length - 4; i++) {
    if (words[i] === words[i + 2] && words[i + 1] === words[i + 3]) return false;
  }
  return true;
}

/** Recognizes immediate spoken cancellations regardless of wake word. */
export function isStreamingCancelPhrase(raw: string): boolean {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/u, "");
  return /^(?:(?:director|actually)[,.]? +)?(?:please +)?(?:stop(?: it| listening)?|cancel)$/u.test(
    normalized,
  );
}

/**
 * Streaming speech turn controller with strict destination-generation epochs.
 * - Previews only invoke `onPreview` with frozen `{ kind: "partial", text }` objects.
 * - `finish()` preempts any running preview and runs a fresh full-context final decode.
 * - Cancellation, focus loss, remounting, or starting a newer turn always wins over delayed results.
 */
export function createStreamingSpeech(options: {
  readonly transcribe: (
    audio: Float32Array,
    kind: "preview" | "final",
    signal: AbortSignal,
  ) => Promise<string>;
}): StreamingSpeechController {
  let target: string | null = null;
  let generation = 0;
  let turn = 0;
  let phase: "idle" | "listening" | "finishing" | "cancelled" = "idle";
  let turnTarget: string | null = null;
  let turnGeneration = 0;
  let onPreview: ((preview: StreamingPreview) => void) | undefined;

  let chunks: Float32Array[] = [];
  let totalSamples = 0;
  let hadOnset = false;
  let lastPreviewAt = 0;
  let lastPreviewText = "";
  let previewController: AbortController | null = null;
  let finalController: AbortController | null = null;

  const isLiveTurn = (
    expectedTurn: number,
    expectedPhase: "listening" | "finishing",
    expectedTarget: string | null,
    expectedGeneration: number,
  ) =>
    turn === expectedTurn &&
    phase === expectedPhase &&
    target !== null &&
    target === expectedTarget &&
    generation === expectedGeneration;

  const abortPreview = () => {
    previewController?.abort();
    previewController = null;
  };

  const resetAudio = () => {
    chunks = [];
    totalSamples = 0;
    hadOnset = false;
    lastPreviewAt = 0;
    lastPreviewText = "";
  };

  const cancel = () => {
    phase = "cancelled";
    abortPreview();
    finalController?.abort();
    finalController = null;
    resetAudio();
  };

  const selectDestination = (id: string | null) => {
    generation++;
    target = id;
    cancel();
    return generation;
  };

  const concatAudio = (): Float32Array => {
    const out = new Float32Array(totalSamples);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  };

  const triggerPreview = (expectedTurn: number) => {
    if (previewController || !onPreview) return;
    const expectedTarget = turnTarget;
    const expectedGeneration = turnGeneration;
    const controller = new AbortController();
    previewController = controller;
    lastPreviewAt = totalSamples;
    const snapshot = concatAudio();

    let pendingPreview: Promise<string>;
    try {
      pendingPreview = options.transcribe(snapshot, "preview", controller.signal);
    } catch {
      if (previewController === controller) previewController = null;
      return;
    }

    void pendingPreview
      .then((raw) => {
        if (
          controller.signal.aborted ||
          !isLiveTurn(expectedTurn, "listening", expectedTarget, expectedGeneration)
        ) {
          return;
        }
        const cleaned = raw.replace(/\s+/gu, " ").trim();
        if (!isUsablePreview(cleaned) || cleaned === lastPreviewText) return;
        lastPreviewText = cleaned;
        onPreview?.(Object.freeze({ kind: "partial", text: cleaned }));
      })
      .catch(() => undefined)
      .finally(() => {
        if (previewController === controller) previewController = null;
      });
  };

  const beginTurn = (turnOptions?: {
    readonly onPreview?: (preview: StreamingPreview) => void;
  }) => {
    if (target === null) throw new Error("No active speech destination");
    cancel();
    turn++;
    phase = "listening";
    turnTarget = target;
    turnGeneration = generation;
    onPreview = turnOptions?.onPreview;
    resetAudio();
  };

  const push = (frame: Float32Array) => {
    if (phase !== "listening") return;
    if (!(frame instanceof Float32Array) || frame.length === 0) {
      cancel();
      throw new Error("Invalid PCM frame");
    }
    if (totalSamples + frame.length > MAX_TURN_SAMPLES) {
      cancel();
      throw new Error("Speech turn exceeded 15 second maximum");
    }
    let peak = 0;
    for (let i = 0; i < frame.length; i++) {
      const sample = frame[i]!;
      if (!Number.isFinite(sample) || Math.abs(sample) > 1) {
        cancel();
        throw new Error("PCM sample out of range");
      }
      const abs = Math.abs(sample);
      if (abs > peak) peak = abs;
    }
    if (peak >= ONSET_PEAK_THRESHOLD) hadOnset = true;

    chunks.push(new Float32Array(frame));
    totalSamples += frame.length;

    const readyForFirst = lastPreviewAt === 0 && totalSamples >= FIRST_PREVIEW_SAMPLES;
    const readyForNext = lastPreviewAt > 0 && totalSamples - lastPreviewAt >= PREVIEW_STEP_SAMPLES;
    if (hadOnset && (readyForFirst || readyForNext)) {
      triggerPreview(turn);
    }
  };

  const finish = async (): Promise<StreamingFinishResult> => {
    const expectedTurn = turn;
    const expectedTarget = turnTarget;
    const expectedGeneration = turnGeneration;
    if (!isLiveTurn(expectedTurn, "listening", expectedTarget, expectedGeneration)) {
      return { kind: "stale" };
    }

    abortPreview();
    if (!hadOnset || totalSamples === 0) {
      phase = "idle";
      resetAudio();
      return { kind: "silent" };
    }

    phase = "finishing";
    const audio = concatAudio();
    resetAudio();

    const controller = new AbortController();
    finalController = controller;
    let raw = "";
    try {
      raw = await options.transcribe(audio, "final", controller.signal);
    } catch {
      if (
        controller.signal.aborted ||
        !isLiveTurn(expectedTurn, "finishing", expectedTarget, expectedGeneration)
      ) {
        return { kind: "stale" };
      }
      phase = "idle";
      return { kind: "empty" };
    } finally {
      if (finalController === controller) finalController = null;
    }

    if (
      controller.signal.aborted ||
      !isLiveTurn(expectedTurn, "finishing", expectedTarget, expectedGeneration)
    ) {
      return { kind: "stale" };
    }

    phase = "idle";
    const text = raw.replace(/\s+/gu, " ").trim();
    if (!text) return { kind: "empty" };
    if (isStreamingCancelPhrase(text)) return { kind: "cancel", text };
    return {
      kind: "final",
      text,
      target: expectedTarget!,
      generation: expectedGeneration,
    };
  };

  return {
    selectDestination,
    beginTurn,
    push,
    cancel,
    finish,
    state: () => ({ target, generation, phase, turn }),
  };
}
