import { collectEditorSamples, editorStreamGate, editorTurnGate } from "./editorSamples.ts";
import * as Electron from "electron";

// No app bridge, network access or external scripts. Give the visible banner a secure,
// in-memory origin so Chromium can use the microphone only during a local editing session.
const origin = "https://director-microphone.invalid/";
const worklet = `
class EditorInput extends AudioWorkletProcessor {
  constructor() {
    super();
    this.gate = (${editorTurnGate.toString()})(${collectEditorSamples.toString()});
    this.port.onmessage = () => {
      if (!this.gate.ready()) this.port.postMessage("stop");
    };
  }
  process(inputs) {
    const block = inputs[0]?.[0];
    if (!block) return true;
    const result = this.gate.push(block);
    if (result === null) return true;
    if (result === "stop") {
      this.port.postMessage("stop");
      return false;
    }
    this.port.postMessage(result, [result.buffer]);
    return true;
  }
}
registerProcessor("editor-input", EditorInput);`;

const streamWorklet = `
class EditorStreamInput extends AudioWorkletProcessor {
  constructor() {
    super();
    this.gate = (${editorStreamGate.toString()})();
    this.port.onmessage = () => {
      if (!this.gate.ready()) this.port.postMessage("stop");
    };
  }
  process(inputs) {
    const block = inputs[0]?.[0];
    if (!block) return true;
    const result = this.gate.push(block);
    if (result === null) return true;
    if (result === "stop") {
      this.port.postMessage("stop");
      return false;
    }
    if (result.frame) {
      this.port.postMessage(result, [result.frame.buffer]);
    } else {
      this.port.postMessage(result);
    }
    return true;
  }
}
registerProcessor("editor-stream-input", EditorStreamInput);`;

let partition: Electron.Session | undefined;
export function editorBannerSession(html: string) {
  if (partition) return partition;
  const session = Electron.session.fromPartition("director-local-editor", { cache: false });
  session.protocol.handle("https", (request) =>
    request.url === origin + "input.js"
      ? new Response(worklet, { headers: { "Content-Type": "text/javascript" } })
      : request.url === origin + "stream-input.js"
        ? new Response(streamWorklet, { headers: { "Content-Type": "text/javascript" } })
        : request.url === origin
          ? new Response(html, {
              headers: {
                "Content-Type": "text/html;charset=utf-8",
                "Content-Security-Policy":
                  "default-src 'none'; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'none'; frame-src 'none'",
              },
            })
          : new Response(null, { status: 403 }),
  );
  session.setPermissionCheckHandler(
    (contents, permission, _, details) =>
      permission === "media" && contents?.getURL() === origin && details.mediaType === "audio",
  );
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(
      permission === "media" &&
        contents.getURL() === origin &&
        details.isMainFrame &&
        "mediaTypes" in details &&
        details.mediaTypes?.length === 1 &&
        details.mediaTypes[0] === "audio",
    );
  });
  partition = session;
  return session;
}

// Serialized with no bindings or external inputs. Closing the banner destroys its stream.
async function captureTurn() {
  const local = window as Window & { nextTurn?: () => Promise<Float32Array> };
  if (local.nextTurn) return local.nextTurn();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
  });
  let context: AudioContext | undefined;
  try {
    context = new AudioContext({ sampleRate: 16000 });
    if (context.sampleRate !== 16000) throw Error("Unsupported microphone rate");
    await context.resume();
    await context.audioWorklet.addModule("/input.js");
    const source = context.createMediaStreamSource(stream);
    const input = new AudioWorkletNode(context, "editor-input", {
      channelCount: 1,
      channelCountMode: "explicit",
      numberOfOutputs: 0,
    });
    let pending: ReturnType<typeof Promise.withResolvers<Float32Array>> | undefined;
    let stopped = false;
    const fail = () => {
      if (stopped) return;
      stopped = true;
      for (const track of stream.getTracks()) track.stop();
      void context?.close();
      pending?.reject(Error("Microphone stopped"));
      // Same local-only stop path as the visible banner. Overlapping speech stays in the worklet.
      document.getElementById("stop")?.click();
    };
    input.addEventListener("processorerror", fail, { once: true });
    input.port.addEventListener("messageerror", fail, { once: true });
    input.port.addEventListener("message", (event) => {
      if (!pending || !(event.data instanceof Float32Array)) return fail();
      pending.resolve(event.data);
      pending = undefined;
    });
    input.port.start();
    stream.getAudioTracks()[0]?.addEventListener("ended", fail, { once: true });
    local.nextTurn = () => {
      if (pending || stopped) throw Error("Microphone unavailable");
      pending = Promise.withResolvers<Float32Array>();
      input.port.postMessage("ready", []);
      return pending.promise;
    };
    pending = Promise.withResolvers<Float32Array>();
    source.connect(input);
    return pending.promise;
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    await context?.close();
    throw error;
  }
}

type EditorStreamEvent =
  | { readonly kind: "frame"; readonly frame: Float32Array }
  | { readonly kind: "end"; readonly frame?: Float32Array };

// Serialized with no bindings or external inputs. Closing the banner destroys its stream.
async function captureStreamStep(rearm: boolean): Promise<EditorStreamEvent> {
  const local = window as Window & {
    nextStreamStep?: (rearm: boolean) => Promise<EditorStreamEvent>;
  };
  if (local.nextStreamStep) return local.nextStreamStep(rearm);
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
  });
  let context: AudioContext | undefined;
  try {
    context = new AudioContext({ sampleRate: 16000 });
    if (context.sampleRate !== 16000) throw Error("Unsupported microphone rate");
    await context.resume();
    await context.audioWorklet.addModule("/stream-input.js");
    const source = context.createMediaStreamSource(stream);
    const input = new AudioWorkletNode(context, "editor-stream-input", {
      channelCount: 1,
      channelCountMode: "explicit",
      numberOfOutputs: 0,
    });
    const queued: EditorStreamEvent[] = [];
    let pending: ReturnType<typeof Promise.withResolvers<EditorStreamEvent>> | undefined;
    let stopped = false;
    const fail = () => {
      if (stopped) return;
      stopped = true;
      queued.length = 0;
      for (const track of stream.getTracks()) track.stop();
      void context?.close();
      pending?.reject(Error("Microphone stopped"));
      pending = undefined;
      // Same local-only stop path as the visible banner. Overlapping speech stays in the worklet.
      document.getElementById("stop")?.click();
    };
    input.addEventListener("processorerror", fail, { once: true });
    input.port.addEventListener("messageerror", fail, { once: true });
    input.port.addEventListener("message", (event) => {
      if (stopped) return;
      const data: unknown = event.data;
      if (
        !data ||
        typeof data !== "object" ||
        !("kind" in data) ||
        (data.kind !== "frame" && data.kind !== "end")
      ) {
        return fail();
      }
      const frame = "frame" in data ? data.frame : undefined;
      if (data.kind === "frame" && !(frame instanceof Float32Array)) return fail();
      if (frame !== undefined && !(frame instanceof Float32Array)) return fail();
      const item: EditorStreamEvent =
        data.kind === "frame"
          ? { kind: "frame", frame: frame as Float32Array }
          : frame
            ? { kind: "end", frame }
            : { kind: "end" };
      if (pending) {
        const current = pending;
        pending = undefined;
        current.resolve(item);
        return;
      }
      if (queued.length >= 256) return fail();
      queued.push(item);
    });
    input.port.start();
    stream.getAudioTracks()[0]?.addEventListener("ended", fail, { once: true });
    local.nextStreamStep = (shouldRearm: boolean) => {
      if (pending || stopped) throw Error("Microphone unavailable");
      if (shouldRearm) {
        if (queued.length > 0) {
          fail();
          throw Error("Microphone unavailable");
        }
        input.port.postMessage("ready", []);
      }
      const ready = queued.shift();
      if (ready) return Promise.resolve(ready);
      pending = Promise.withResolvers<EditorStreamEvent>();
      return pending.promise;
    };
    pending = Promise.withResolvers<EditorStreamEvent>();
    source.connect(input);
    return pending.promise;
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    await context?.close();
    throw error;
  }
}

const MAX_STREAM_FRAME_SAMPLES = 32000;
const MAX_STREAM_TURN_SAMPLES = 240000;
const startedStreamBanners = new WeakSet<Electron.BrowserWindow>();

export async function readEditorTurn(banner: Electron.BrowserWindow) {
  if (!banner.isVisible() || banner.webContents.getURL() !== origin)
    throw Error("No active banner");
  const audio: unknown = await banner.webContents.executeJavaScript(
    "(" + captureTurn.toString() + ")()",
  );
  if (!(audio instanceof Float32Array) || audio.length > 160000) throw Error("Invalid audio");
  return audio;
}

export async function* readEditorStream(
  banner: Electron.BrowserWindow,
): AsyncGenerator<Float32Array> {
  let rearm = startedStreamBanners.has(banner);
  let totalSamples = 0;
  while (true) {
    if (banner.isDestroyed() || !banner.isVisible() || banner.webContents.getURL() !== origin)
      throw Error("No active banner");
    const step: unknown = await banner.webContents.executeJavaScript(
      "(" + captureStreamStep.toString() + ")(" + (rearm ? "true" : "false") + ")",
    );
    startedStreamBanners.add(banner);
    rearm = false;
    if (!step || typeof step !== "object") throw Error("Invalid audio");
    const kind = (step as { kind?: unknown }).kind;
    const frame = (step as { frame?: unknown }).frame;
    if (kind !== "frame" && kind !== "end") throw Error("Invalid audio");
    if (frame !== undefined) {
      if (
        !(frame instanceof Float32Array) ||
        !frame.length ||
        frame.length > MAX_STREAM_FRAME_SAMPLES
      )
        throw Error("Invalid audio");
      totalSamples += frame.length;
      if (totalSamples > MAX_STREAM_TURN_SAMPLES) throw Error("Invalid audio");
      yield frame;
    } else if (kind === "frame") {
      throw Error("Invalid audio");
    }
    if (kind === "end") return;
  }
}

export const editorBannerUrl = origin;
