export const DEVICE_CANNOT_LISTEN = "This computer’s own speech recognition did not start.";

// Two microphone frames without IPC progress should leave the server preview
// available during the pause, even if the desktop helper is still starting.
const BESIDE_SERVER = { progressMs: 240, finalMs: 180, queued: 10 };
// With no server to listen instead, giving up early loses the words. These outlast the helper's own
// limits and hold a whole utterance.
const ALONE = { progressMs: 3000, finalMs: 3500, queued: 400 };

// Stream the existing, echo-cancelled microphone feed. Never put partial words
// into the conversation. Only a final result can win over server recognition.
export function startCallSpeech(alone = false) {
  const limits = alone ? ALONE : BESIDE_SERVER;
  const {
    startNativeCallSpeech: start,
    appendNativeCallSpeech: append,
    finishNativeCallSpeech: finish,
    cancelNativeCallSpeech: cancel,
  } = (typeof window === "undefined" ? undefined : window.desktopBridge) ?? {};
  if (!start || !append || !finish || !cancel) return;
  let id: string | null = null;
  let started = false;
  let closed = false;
  let partial = "";
  let queued = 0;
  let finishing = false;
  let timer: ReturnType<typeof setTimeout>;
  let stopFinal: (() => void) | undefined;
  const abort = () => {
    closed = true;
    clearTimeout(timer);
    stopFinal?.();
    // A session id can arrive after a timeout, mute, or hangup.
    if (id) {
      void cancel(id).catch(() => {});
      id = null;
    }
  };
  const progress = () => {
    if (closed || finishing) return;
    clearTimeout(timer);
    if (!id || queued) timer = setTimeout(abort, limits.progressMs);
  };
  progress();
  let tail = Promise.resolve()
    .then(async () => {
      if (closed) return;
      id = await start();
      if (closed || !id) return abort();
      started = true;
      progress();
    })
    .catch(abort);
  return {
    abort,
    get active() {
      return !closed;
    },
    /** The helper was hearing at some point. False means it could not run at all. */
    get started() {
      return started;
    },
    get partial() {
      return partial;
    },
    push(bytes: Uint8Array) {
      if (closed || finishing) return;
      if (++queued > limits.queued) return abort();
      if (queued === 1 && id) progress();
      tail = tail
        .then(async () => {
          if (closed || !id) return;
          const words = await append(id, bytes);
          queued--;
          if (closed || words == null) return abort();
          partial = words;
          progress();
        })
        .catch(abort);
    },
    async final() {
      if (closed || finishing) return null;
      finishing = true;
      clearTimeout(timer);
      timer = setTimeout(abort, limits.finalMs);
      try {
        return await Promise.race([
          tail
            .then(async () => {
              if (!id || closed) return null;
              const text = await finish(id);
              if (closed) return null;
              id = null;
              return text;
            })
            .catch(() => null),
          new Promise<null>((resolve) => {
            stopFinal = () => resolve(null);
          }),
        ]);
      } finally {
        abort();
      }
    },
  };
}
