/** Everything is compared at 8 kHz, which holds what makes a voice recognizable. */
const RATE = 8000;
const PER_MS = RATE / 1000;
/** How late a loudspeaker's sound may come back: a wireless speaker adds up to half a second. */
const MAX_DELAY_MS = 650;
/** The page only knows about when a piece starts to play. */
const EARLY_MS = 50;
/**
 * How much alike the two must be, from 0 to 1. The Director's own voice coming back scored 0.7 or
 * more, a person 0.5 or less, and a person talking over that echo about 0.4.
 */
const ALIKE = 0.65;
/** Below this the played sound is a pause, which matches anything. */
const SILENT = 0.002;

/** Averages groups of samples, for rates that are a multiple of 8 kHz; null for any other. */
function at8k(bytes: Uint8Array, sampleRate: number) {
  const step = sampleRate / RATE;
  if (!Number.isInteger(step)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Float32Array(Math.floor(bytes.byteLength / 2 / step));
  for (let i = 0; i < samples.length; i++) {
    let sum = 0;
    for (let j = 0; j < step; j++) sum += view.getInt16((i * step + j) * 2, true);
    samples[i] = sum / step / 32768;
  }
  return samples;
}

/** Lifts the high notes, so two voices are not alike only for being equally deep. */
function sharpen(samples: Float32Array) {
  for (let i = samples.length - 1; i > 0; i--) samples[i]! -= 0.9 * samples[i - 1]!;
  if (samples.length) samples[0] = 0;
  return samples;
}

/**
 * Tells whether the microphone is only hearing what the page itself played a moment ago. The
 * browser cancels most echo; this is for what is too loud or too late for it. A person talking over
 * the reply changes the sound enough to be heard as a person.
 */
export function createOwnSound() {
  let played: { starts: number; samples: Float32Array }[] = [];
  return {
    played(bytes: Uint8Array, sampleRate: number, starts: number) {
      const samples = at8k(bytes, sampleRate);
      if (samples?.length) played.push({ starts, samples });
    },
    /** `bytes` is 16 kHz sound that ended at `now`. */
    matches(bytes: Uint8Array, now: number) {
      const length = Math.floor(bytes.byteLength / 4);
      const from = now - length / PER_MS - MAX_DELAY_MS;
      played = played.filter((piece) => piece.starts + piece.samples.length / PER_MS > from);
      if (!played.length || !length) return false;
      const heard = sharpen(at8k(bytes, 16_000)!);
      const reference = new Float32Array(length + (MAX_DELAY_MS + EARLY_MS) * PER_MS);
      for (const piece of played) {
        const at = Math.round((piece.starts - from) * PER_MS);
        for (let i = Math.max(0, -at); i < piece.samples.length && at + i < reference.length; i++)
          reference[at + i] = piece.samples[i]!;
      }
      sharpen(reference);
      let heardEnergy = 0;
      for (const sample of heard) heardEnergy += sample * sample;
      if (!heardEnergy) return false;
      let energy = 0;
      for (let i = 0; i < length; i++) energy += reference[i]! ** 2;
      const silent = length * SILENT ** 2;
      for (let start = 0; ; start++) {
        if (energy > silent) {
          let sum = 0;
          for (let i = 0; i < length; i++) sum += heard[i]! * reference[start + i]!;
          if (Math.abs(sum) > ALIKE * Math.sqrt(energy * heardEnergy)) return true;
        }
        if (start + length >= reference.length) return false;
        energy += reference[start + length]! ** 2 - reference[start]! ** 2;
      }
    },
  };
}
