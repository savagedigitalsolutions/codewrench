/** The quietest start of a word is louder than this; the voice's own background is not. */
const AUDIBLE = 60;
/** Kept before the first sound, so no word is clipped. */
const KEEP_MS = 30;
/** More than this is not the voice's usual opening, so the rest is played as it came. */
const LONGEST_MS = 400;

/**
 * Shortens the silence a voice opens a sentence with, a tenth of a second or more, in 16-bit mono
 * sound that arrives in pieces. Every piece is passed on at once, a silent one as its last part.
 */
export function createLeadingSilenceTrim() {
  let open = false;
  let dropped = 0;
  return (pcm: Uint8Array, sampleRate: number): Uint8Array => {
    if (open) return pcm;
    const bytes = (ms: number) => Math.round((sampleRate * ms) / 1000) * 2;
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    let first = 0;
    while (first + 1 < pcm.length && Math.abs(view.getInt16(first, true)) < AUDIBLE) first += 2;
    const start = Math.max(0, first - bytes(KEEP_MS));
    dropped += start;
    open = first + 1 < pcm.length || dropped > bytes(LONGEST_MS);
    return dropped > bytes(LONGEST_MS) ? pcm : pcm.subarray(start);
  };
}
