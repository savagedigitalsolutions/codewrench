// @effect-diagnostics nodeBuiltinImport:off -- Uses setImmediate yield to allow abort checks before returning veto result.
import * as NodeTimersPromises from "node:timers/promises";

// Mono 16 kHz Float32 PCM in [-1, 1]. Fixed 32 ms Hann windows, 10 ms hop.
const FFT_SIZE = 512;
const MEL_BANDS = 40;
const MIN_SAMPLES = 8_000;
const MAX_SAMPLES = 240_000;
const ENROLLMENT_COUNT = 6;

/** Frozen Euclidean distance threshold calibrated on offline development speech only. */
export const SPEAKER_VETO_CUTOFF = 4.036;

const makeTable = (fn: (i: number) => number) =>
  Float64Array.from({ length: FFT_SIZE }, (_, i) => fn(i));
const HANN = makeTable((i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
const COS = makeTable((i) => Math.cos((2 * Math.PI * i) / FFT_SIZE));
const SIN = makeTable((i) => -Math.sin((2 * Math.PI * i) / FFT_SIZE));
const BIT_REVERSE = makeTable((i) =>
  Number.parseInt(i.toString(2).padStart(9, "0").split("").toReversed().join(""), 2),
);
const MEL_BIN = makeTable(
  (i) => ((MEL_BANDS + 1) * Math.log1p((i * 16_000) / FFT_SIZE / 700)) / Math.log1p(8_000 / 700),
);

function frameSpectrum(pcm: Float32Array, offset: number): Float64Array {
  const re = makeTable((i) => pcm[offset + BIT_REVERSE[i]!]! * HANN[BIT_REVERSE[i]!]!);
  const im = new Float64Array(FFT_SIZE);
  for (let half = 1; half < FFT_SIZE; half *= 2) {
    for (let base = 0; base < FFT_SIZE; base += 2 * half) {
      for (let j = 0; j < half; j++) {
        const a = base + j;
        const b = a + half;
        const k = (j * FFT_SIZE) / (2 * half);
        const realPart = COS[k]! * re[b]! - SIN[k]! * im[b]!;
        const imagPart = SIN[k]! * re[b]! + COS[k]! * im[b]!;
        re[b] = re[a]! - realPart;
        im[b] = im[a]! - imagPart;
        re[a] = re[a]! + realPart;
        im[a] = im[a]! + imagPart;
      }
    }
  }
  const power = new Float64Array(MEL_BANDS + 2);
  for (let i = 1; i < FFT_SIZE / 2; i++) {
    const p = re[i]! ** 2 + im[i]! ** 2;
    const bin = Math.floor(MEL_BIN[i]!);
    const frac = MEL_BIN[i]! - bin;
    power[bin] = power[bin]! + p * (1 - frac);
    power[bin + 1] = power[bin + 1]! + p * frac;
  }
  const log = power.slice(1, -1).map((v) => Math.log(v + 1e-9));
  let mean = 0;
  for (let i = 0; i < MEL_BANDS; i++) mean += log[i]!;
  mean /= MEL_BANDS;
  return log.map((v) => v - mean);
}

// First strong peak near maximum normalized autocorrelation, downsampled by two.
function pitchPeriod(pcm: Float32Array, start: number): number | undefined {
  const down = Float64Array.from(
    { length: 256 },
    (_, i) => pcm[start + 2 * i]! + pcm[start + 2 * i + 1]!,
  );
  const corr = new Float64Array(118);
  let best = 0;
  for (let lag = 20; lag < corr.length; lag++) {
    let ab = 0;
    let aa = 0;
    let bb = 0;
    for (let i = 0; i < 138; i++) {
      const a = down[i]!;
      const b = down[i + lag]!;
      ab += a * b;
      aa += a * a;
      bb += b * b;
    }
    corr[lag] = ab / Math.sqrt(aa * bb + 1e-15);
    if (corr[lag]! > best) best = corr[lag]!;
  }
  for (let i = 21; i < 117; i++) {
    const value = corr[i]!;
    if (value > 0.6 && value >= best * 0.93 && value >= corr[i - 1]! && value > corr[i + 1]!) {
      return i;
    }
  }
  return undefined;
}

function extractAcousticFeatures(pcm: Float32Array): readonly number[] | null {
  if (!(pcm instanceof Float32Array) || pcm.length < MIN_SAMPLES || pcm.length > MAX_SAMPLES) {
    return null;
  }
  for (let i = 0; i < pcm.length; i++) {
    const value = pcm[i]!;
    if (!Number.isFinite(value) || Math.abs(value) > 1) return null;
  }
  const energy: number[] = [];
  let peak = 0;
  for (let i = 0; i + FFT_SIZE <= pcm.length; i += 160) {
    let sum = 0;
    for (let j = i; j < i + FFT_SIZE; j++) sum += pcm[j]! * pcm[j]!;
    const avgEnergy = sum / FFT_SIZE;
    energy.push(avgEnergy);
    if (avgEnergy > peak) peak = avgEnergy;
  }
  if (peak < 1e-5) return null;

  const frames: Float64Array[] = [];
  const periods: number[] = [];
  for (let i = 0; i < energy.length; i++) {
    if (energy[i]! < peak * 0.003) continue;
    frames.push(frameSpectrum(pcm, i * 160));
    const p = pitchPeriod(pcm, i * 160);
    if (p !== undefined) periods.push(p);
  }
  if (frames.length < 45 || periods.length < 15) return null;
  periods.sort((a, b) => a - b);

  const avg = (fn: (frame: Float64Array) => number) => {
    let sum = 0;
    for (const frame of frames) sum += fn(frame);
    return sum / frames.length;
  };
  const means = Array.from({ length: MEL_BANDS }, (_, band) => avg((frame) => frame[band]!));
  const stds = means.map((mean, band) => Math.sqrt(avg((frame) => (frame[band]! - mean) ** 2)));
  const meanStd = stds.reduce((acc, v) => acc + v, 0) / MEL_BANDS;
  if (meanStd < 0.5) return null;

  const quantiles = [0.25, 0.5, 0.75].map(
    (q) => 10 * Math.log(periods[Math.floor(periods.length * q)]!),
  );
  return [...means, ...stds.map((v) => v * 0.7), ...quantiles];
}

declare const sampleBrand: unique symbol;
declare const profileBrand: unique symbol;

export interface SpeakerSampleToken {
  readonly [sampleBrand]: "speaker-sample";
}

export interface SpeakerProfileToken {
  readonly [profileBrand]: "speaker-profile";
}

export type SpeakerVetoReason = "similar" | "mismatch" | "unavailable" | "unknown" | "cancelled";

export interface SpeakerVetoResult {
  readonly veto: boolean;
  readonly reason: SpeakerVetoReason;
  /** Optional speaker verification is strictly veto-only and never grants access. */
  readonly grantsAccess: false;
}

const sampleVectors = new WeakMap<SpeakerSampleToken, readonly number[]>();
const profileVectors = new WeakMap<SpeakerProfileToken, readonly number[]>();

function makeToken<T extends object>(): T {
  return Object.freeze(Object.create(null)) as T;
}

export function sampleSpeakerAudio(pcm: Float32Array): SpeakerSampleToken | null {
  const vector = extractAcousticFeatures(pcm);
  if (!vector) return null;
  const token = makeToken<SpeakerSampleToken>();
  sampleVectors.set(token, vector);
  return token;
}

export function enrollSpeakerProfile(
  samples: readonly SpeakerSampleToken[],
): SpeakerProfileToken | null {
  if (
    !Array.isArray(samples) ||
    samples.length !== ENROLLMENT_COUNT ||
    new Set(samples).size !== ENROLLMENT_COUNT
  ) {
    return null;
  }
  const rows: (readonly number[])[] = [];
  for (const token of samples) {
    const vector = sampleVectors.get(token);
    if (!vector) return null;
    rows.push(vector);
  }
  const centroid = rows[0]!.map(
    (_, idx) => rows.reduce((sum, row) => sum + row[idx]!, 0) / rows.length,
  );
  const profile = makeToken<SpeakerProfileToken>();
  profileVectors.set(profile, centroid);
  return profile;
}

export function speakerDistance(
  profile: SpeakerProfileToken | null | undefined,
  probe: SpeakerSampleToken | null | undefined,
): number {
  if (!profile || !probe) return Number.POSITIVE_INFINITY;
  const a = profileVectors.get(profile);
  const b = sampleVectors.get(probe);
  if (!a || !b || a.length !== b.length) return Number.POSITIVE_INFINITY;
  let sumSq = 0;
  for (let i = 0; i < a.length; i++) sumSq += (a[i]! - b[i]!) ** 2;
  return Math.sqrt(sumSq);
}

function makeVetoResult(reason: SpeakerVetoReason): SpeakerVetoResult {
  return Object.freeze({
    veto: reason !== "similar",
    reason,
    grantsAccess: false,
  });
}

/**
 * Optional local acoustic speaker veto. Disabled by default (`enabled !== true` vetoes).
 * Provides no liveness or anti-spoofing assurance (audio replay can match) and NEVER grants access.
 * Callers must process spoken stop/cancel commands independently before calling this check.
 */
export async function evaluateSpeakerVeto(request: {
  readonly enabled?: boolean;
  readonly profile: SpeakerProfileToken | null | undefined;
  readonly probe: SpeakerSampleToken | null | undefined;
  readonly signal?: AbortSignal;
}): Promise<SpeakerVetoResult> {
  try {
    const { enabled, profile, probe, signal } = request;
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      return makeVetoResult("unknown");
    }
    if (signal?.aborted) return makeVetoResult("cancelled");
    if (enabled !== true) return makeVetoResult("unavailable");
    if (!profile || !probe || !profileVectors.has(profile) || !sampleVectors.has(probe)) {
      return makeVetoResult("unknown");
    }
    const distance = speakerDistance(profile, probe);
    await NodeTimersPromises.setImmediate();
    if (signal?.aborted) return makeVetoResult("cancelled");
    return makeVetoResult(
      Number.isFinite(distance) && distance < SPEAKER_VETO_CUTOFF ? "similar" : "mismatch",
    );
  } catch {
    return makeVetoResult("unavailable");
  }
}
