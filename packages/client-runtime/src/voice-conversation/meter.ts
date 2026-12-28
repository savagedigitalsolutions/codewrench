export interface VoiceLevels {
  readonly audioLevel: number;
  readonly silenceProgress: number;
}

/** Each call surface owns one meter. Audio samples should only wake the visualizers. */
export function createVoiceMeter() {
  let snapshot: VoiceLevels = { audioLevel: 0, silenceProgress: 0 };
  const listeners = new Set<() => void>();
  function set(next: VoiceLevels) {
    if (
      next.audioLevel === snapshot.audioLevel &&
      next.silenceProgress === snapshot.silenceProgress
    )
      return;
    snapshot = { ...next };
    for (const notify of listeners) notify();
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    set,
    setAudioLevel: (audioLevel: number) => set({ ...snapshot, audioLevel }),
    setSilenceProgress: (silenceProgress: number) => set({ ...snapshot, silenceProgress }),
  };
}
export type VoiceMeter = ReturnType<typeof createVoiceMeter>;
