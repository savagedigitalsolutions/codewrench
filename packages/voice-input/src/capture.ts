import type { PcmFrame } from "./pcm-queue.js";
export interface PcmCaptureOptions {
  sessionId: string;
  onFrame: (frame: PcmFrame) => void;
  onRms?: (rms: number) => void;
  onError?: (error: Error) => void;
  sampleRate?: number;
  workletUrl?: string;
  mediaDevices?: Pick<MediaDevices, "getUserMedia">;
  createContext?: (options: AudioContextOptions) => AudioContext;
  createWorklet?: (context: AudioContext) => AudioWorkletNode;
}
/** Single-use session. A stopped instance never reacquires the microphone. */
export function createPcmCapture(options: PcmCaptureOptions) {
  let state: "idle" | "starting" | "recording" | "paused" | "stopped" = "idle";
  let stream: MediaStream | undefined;
  let context: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: AudioWorkletNode | undefined;
  let sequence = 0;
  let controlId = 0;
  let startPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  const controls = new Map<number, () => void>();
  let lastRms = -Infinity;
  const isStopped = () => state === "stopped";
  const report = (cause: unknown) =>
    options.onError?.(cause instanceof Error ? cause : new Error(String(cause)));
  async function cleanup() {
    if (node) {
      node.port.onmessage = null;
      node.port.close();
      node.disconnect();
      node = undefined;
    }
    source?.disconnect();
    source = undefined;
    for (const track of stream?.getTracks() ?? []) {
      track.onended = null;
      track.stop();
    }
    stream = undefined;
    const old = context;
    context = undefined;
    for (const resolve of controls.values()) resolve();
    controls.clear();
    if (old && old.state !== "closed") await old.close();
    options.onRms?.(0);
  }
  function control(type: "pause" | "resume" | "flush") {
    if (!node || context?.state !== "running") return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const id = ++controlId;
      const timer = setTimeout(() => {
        controls.delete(id);
        reject(new Error("Audio capture did not flush"));
      }, 1000);
      controls.set(id, () => {
        clearTimeout(timer);
        resolve();
      });
      node!.port.postMessage({ type, id });
    });
  }
  async function stop() {
    if (stopPromise) return stopPromise;
    state = "stopped";
    stopPromise = (async () => {
      try {
        if (node) await control("pause");
      } catch (error) {
        report(error);
      } finally {
        await cleanup();
      }
    })();
    return stopPromise;
  }
  async function start() {
    if (startPromise) return startPromise;
    if (state !== "idle") throw new Error("Capture sessions cannot restart");
    state = "starting";
    startPromise = (async () => {
      try {
        const devices = options.mediaDevices ?? globalThis.navigator?.mediaDevices;
        if (!devices) throw new Error("Microphone capture requires a secure browser context");
        const acquired = await devices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
          video: false,
        });
        if (isStopped()) {
          acquired.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = acquired;
        context = (options.createContext ?? ((settings) => new AudioContext(settings)))({
          sampleRate: options.sampleRate ?? 16000,
        });
        if (context.sampleRate !== (options.sampleRate ?? 16000))
          throw new Error("Browser cannot provide the required PCM sample rate");
        await context.audioWorklet.addModule(
          options.workletUrl ?? new URL("./pcm-worklet.js", import.meta.url).href,
        );
        if (isStopped()) return;
        node =
          options.createWorklet?.(context) ?? new AudioWorkletNode(context, "portable-voice-pcm");
        node.port.onmessage = ({ data }: MessageEvent) => {
          if (data?.type === "control") {
            controls.get(data.id)?.();
            controls.delete(data.id);
            return;
          }
          if (data?.type !== "pcm" || !(data.pcm instanceof ArrayBuffer)) return;
          try {
            options.onFrame({
              sessionId: options.sessionId,
              sequence: sequence++,
              pcm: data.pcm,
              sampleRate: data.sampleRate,
              channels: 1,
              durationMs: (data.pcm.byteLength / 2 / data.sampleRate) * 1000,
            });
            const now = performance.now();
            if (now - lastRms >= 50) {
              lastRms = now;
              options.onRms?.(data.rms);
            }
          } catch (error) {
            report(error);
            void stop();
          }
        };
        node.onprocessorerror = () => {
          report(new Error("Audio processor stopped"));
          void stop();
        };
        source = context.createMediaStreamSource(stream);
        source.connect(node);
        node.connect(context.destination);
        for (const track of stream.getTracks())
          track.onended = () => {
            report(new Error("Microphone disconnected"));
            void stop();
          };
        await context.resume();
        if (!isStopped()) state = "recording";
      } catch (error) {
        state = "stopped";
        await cleanup();
        report(error);
        throw error;
      }
    })();
    return startPromise;
  }
  return {
    start,
    stop,
    get status() {
      return state;
    },
    async pause() {
      if (state !== "recording") return;
      state = "paused";
      try {
        await control("pause");
        if (state === "paused") {
          stream?.getTracks().forEach((track) => {
            track.enabled = false;
          });
          options.onRms?.(0);
        }
      } catch (error) {
        report(error);
        await stop();
      }
    },
    async resume() {
      if (state !== "paused") return;
      try {
        await context?.resume();
        await control("resume");
        if (state === "paused") {
          stream?.getTracks().forEach((track) => {
            track.enabled = true;
          });
          state = "recording";
        }
      } catch (error) {
        report(error);
        await stop();
      }
    },
  };
}
