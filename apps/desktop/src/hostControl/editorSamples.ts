// Serialized into the isolated microphone worklet. No process or module bindings.
// Keep the first 200 ms before speech and 150 ms after it, even after a long quiet lead-in.
export function collectEditorSamples() {
  const samples = new Float32Array(160000);
  let count = 0;
  let first = -1;
  let last = 0;
  let onset = -1;
  let voiced = 0;
  return (block: Float32Array): Float32Array | null => {
    if (!block.length || count + block.length > samples.length) throw Error("Invalid audio block");
    samples.set(block, count);
    let energy = 0;
    for (const value of block) energy += value * value;
    if (energy / block.length > 0.018 ** 2) {
      voiced += block.length;
      if (onset < 0) onset = count;
      if (first < 0) first = Math.max(0, count - 3200);
      last = count + block.length;
    }
    count += block.length;
    // Allow a natural pause after a short opening such as “Director” (1000 ms),
    // keep a 900 ms window for multi-word sentences so trailing qualifiers like
    // “then cancel” stay in the same turn, and keep 450 ms for short stops and clicks.
    const span = last - onset;
    const silence = voiced >= 1280 && span >= 5120 ? (span < 14400 ? 16000 : 14400) : 7200;
    if (first >= 0 && count - last >= silence) return samples.slice(first, last + 2400);
    // Never interpret an utterance that was still in progress at the limit.
    if (count < samples.length) return null;
    if (first >= 0) throw Error("Unfinished speech");
    return new Float32Array();
  };
}

// During recognition and execution, measure energy only. Never queue speech across
// a write. If an utterance overlaps rearming, discard it rather than accept its tail.
export function editorTurnGate(create: typeof collectEditorSamples) {
  let collect: ReturnType<typeof create> | null = create();
  let loud = 0;
  let overlapping = false;
  let quiet = 0;
  let stopped = false;
  return {
    ready() {
      if (stopped || collect || loud > 0 || overlapping) return false;
      collect = create();
      return true;
    },
    push(block: Float32Array) {
      if (stopped) return "stop" as const;
      if (collect) {
        const result = collect(block);
        if (result !== null) collect = null;
        return result;
      }
      let energy = 0;
      for (const value of block) energy += value * value;
      if (energy > block.length * 0.018 ** 2) {
        loud += block.length;
        if (overlapping) quiet = 0;
        // Multi-block speech (>= 16 ms) blocks rearming across brief quiet pauses until 450 ms of silence.
        if (loud >= 256) {
          overlapping = true;
          quiet = 0;
        }
        // Require 48 ms of sustained input at 16 kHz to cancel without reacting to isolated clicks.
        if (loud >= 768) {
          stopped = true;
          return "stop" as const;
        }
        return null;
      }
      loud = 0;
      if (overlapping) {
        quiet += block.length;
        if (quiet >= 7200) {
          overlapping = false;
          quiet = 0;
        }
      }
      return null;
    },
  };
}

// Streaming counterpart to editorTurnGate for live preview + final decode (up to 15 s at 16 kHz).
// Serialized into the isolated microphone worklet. No process or module bindings.
// Preserves the 200 ms pre-speech lead-in, 150 ms tail, adaptive endpoint silence, and fail-closed
// overlap protection during recognition and execution.
export function editorStreamGate() {
  const samples = new Float32Array(240000);
  let listening = true;
  let count = 0;
  let first = -1;
  let last = 0;
  let onset = -1;
  let voiced = 0;
  let emitted = 0;
  let loud = 0;
  let overlapping = false;
  let quiet = 0;
  let stopped = false;
  return {
    ready() {
      if (stopped || listening || loud > 0 || overlapping) return false;
      count = 0;
      first = -1;
      last = 0;
      onset = -1;
      voiced = 0;
      emitted = 0;
      listening = true;
      return true;
    },
    push(
      block: Float32Array,
    ):
      | null
      | "stop"
      | { readonly kind: "frame"; readonly frame: Float32Array }
      | { readonly kind: "end"; readonly frame?: Float32Array } {
      if (stopped) return "stop";
      if (listening) {
        if (!block.length || count + block.length > samples.length)
          throw Error("Invalid audio block");
        samples.set(block, count);
        let energy = 0;
        for (const value of block) energy += value * value;
        if (energy / block.length > 0.018 ** 2) {
          voiced += block.length;
          if (onset < 0) {
            onset = count;
            first = Math.max(0, count - 3200);
            emitted = first;
          }
          last = count + block.length;
        }
        count += block.length;
        const span = last - onset;
        const silence = voiced >= 1280 && span >= 5120 ? (span < 14400 ? 16000 : 14400) : 7200;
        if (first >= 0 && count - last >= silence) {
          const end = Math.min(count, last + 2400);
          const frame = end > emitted ? samples.slice(emitted, end) : undefined;
          listening = false;
          return frame ? { kind: "end", frame } : { kind: "end" };
        }
        if (count >= samples.length) {
          listening = false;
          if (first >= 0) {
            stopped = true;
            return "stop";
          }
          return { kind: "end" };
        }
        if (first >= 0) {
          const readyUntil = Math.min(count, last + 2400);
          if (readyUntil - emitted >= 3200) {
            const frame = samples.slice(emitted, readyUntil);
            emitted = readyUntil;
            return { kind: "frame", frame };
          }
        }
        return null;
      }
      let energy = 0;
      for (const value of block) energy += value * value;
      if (energy > block.length * 0.018 ** 2) {
        loud += block.length;
        if (overlapping) quiet = 0;
        if (loud >= 256) {
          overlapping = true;
          quiet = 0;
        }
        if (loud >= 768) {
          stopped = true;
          return "stop";
        }
        return null;
      }
      loud = 0;
      if (overlapping) {
        quiet += block.length;
        if (quiet >= 7200) {
          overlapping = false;
          quiet = 0;
        }
      }
      return null;
    },
  };
}
