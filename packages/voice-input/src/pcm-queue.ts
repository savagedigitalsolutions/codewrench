export interface PcmFrame {
  sessionId: string;
  sequence: number;
  sampleRate: number;
  channels: 1;
  pcm: ArrayBuffer;
  durationMs: number;
}
export class PcmReplayQueue {
  private frames: PcmFrame[] = [];
  private next = 0;
  private acknowledged = -1;
  private halted = false;
  private readonly limit: number;
  constructor(
    readonly sessionId: string,
    private readonly options: {
      send: (frame: PcmFrame) => void;
      maxBufferedMs?: number;
      onOverflow: () => void;
    },
  ) {
    this.limit = Math.min(30_000, Math.max(1, options.maxBufferedMs ?? 30_000));
    if (!Number.isFinite(this.limit)) throw new Error("Invalid buffer limit");
  }
  get pending(): readonly PcmFrame[] {
    return this.frames.map((f) => ({ ...f, pcm: f.pcm.slice(0) }));
  }
  get bufferedMs() {
    return this.frames.reduce((sum, f) => sum + f.durationMs, 0);
  }
  push(frame: PcmFrame): boolean {
    if (this.halted) return false;
    if (frame.sessionId !== this.sessionId || frame.sequence !== this.next)
      throw new Error("PCM session or sequence mismatch");
    if (
      !Number.isFinite(frame.durationMs) ||
      frame.durationMs <= 0 ||
      !Number.isFinite(frame.sampleRate) ||
      frame.sampleRate <= 0 ||
      frame.channels !== 1 ||
      frame.pcm.byteLength === 0 ||
      frame.pcm.byteLength % 2 !== 0 ||
      Math.abs(frame.durationMs - (frame.pcm.byteLength / 2 / frame.sampleRate) * 1000) > 1
    )
      throw new Error("Invalid PCM frame");
    if (this.bufferedMs + frame.durationMs > this.limit) {
      this.halted = true;
      this.options.onOverflow();
      return false;
    }
    this.next++;
    const saved = { ...frame, pcm: frame.pcm.slice(0) };
    this.frames.push(saved);
    this.options.send({ ...saved, pcm: saved.pcm.slice(0) });
    if (this.bufferedMs >= this.limit) {
      this.halted = true;
      this.options.onOverflow();
    }
    return true;
  }
  acknowledge(sessionId: string, sequence: number): boolean {
    if (
      sessionId !== this.sessionId ||
      !Number.isSafeInteger(sequence) ||
      sequence <= this.acknowledged ||
      sequence >= this.next
    )
      return false;
    this.acknowledged = sequence;
    this.frames = this.frames.filter((f) => f.sequence > sequence);
    return true;
  }
  replay(afterSequence = -1) {
    for (const frame of this.pending) if (frame.sequence > afterSequence) this.options.send(frame);
  }
}
