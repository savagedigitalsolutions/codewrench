import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeVM from "node:vm";
import { createPcmCapture } from "../src/capture.js";
import type { PcmFrame } from "../src/pcm-queue.js";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function harness() {
  const frames: PcmFrame[] = [];
  const errors: Error[] = [];
  const track = {
    enabled: true,
    onended: null as null | (() => void),
    stops: 0,
    stop() {
      this.stops++;
    },
  };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  const port = {
    closed: false,
    tail: false,
    onmessage: null as null | ((event: { data: unknown }) => void),
    close() {
      this.closed = true;
    },
    postMessage(data: { type: string; id: number }) {
      queueMicrotask(() => {
        if (data.type === "pause" && this.tail) {
          this.tail = false;
          this.onmessage?.({
            data: { type: "pcm", pcm: new ArrayBuffer(64), sampleRate: 16000, rms: 0.3 },
          });
        }
        this.onmessage?.({ data: { type: "control", id: data.id } });
      });
    },
  };
  const node = { port, connect() {}, disconnect() {}, onprocessorerror: null };
  const context = {
    state: "suspended",
    sampleRate: 16000,
    closed: 0,
    audioWorklet: { addModule: async () => {} },
    destination: {},
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    },
    async resume() {
      this.state = "running";
    },
    async close() {
      this.state = "closed";
      this.closed++;
    },
  };
  let acquisitions = 0;
  const options = {
    sessionId: "s",
    onFrame: (frame: PcmFrame) => frames.push(frame),
    onError: (error: Error) => errors.push(error),
    mediaDevices: {
      getUserMedia: async () => {
        acquisitions++;
        return stream;
      },
    },
    createContext: () => context as unknown as AudioContext,
    createWorklet: () => node as unknown as AudioWorkletNode,
  };
  return {
    frames,
    errors,
    stream,
    track,
    context,
    node,
    port,
    options,
    acquisitions: () => acquisitions,
  };
}
NodeTest.test(
  "capture frames are sequential/session scoped; pause/resume explicit; stop flushes and releases resources",
  async () => {
    const h = harness();
    const capture = createPcmCapture(h.options);
    NodeAssert.equal(h.acquisitions(), 0);
    await capture.start();
    await capture.start();
    NodeAssert.equal(h.acquisitions(), 1);
    h.port.onmessage?.({
      data: { type: "pcm", pcm: new ArrayBuffer(3200), sampleRate: 16000, rms: 0.5 },
    });
    h.port.tail = true;
    await capture.pause();
    NodeAssert.equal(capture.status, "paused");
    NodeAssert.equal(h.track.enabled, false);
    await capture.resume();
    NodeAssert.equal(h.track.enabled, true);
    h.port.tail = true;
    await capture.stop();
    NodeAssert.deepEqual(
      h.frames.map((f) => [f.sequence, f.sessionId]),
      [
        [0, "s"],
        [1, "s"],
        [2, "s"],
      ],
    );
    NodeAssert.equal(h.frames[0]?.durationMs, 100);
    NodeAssert.equal(h.context.closed, 1);
    NodeAssert.equal(h.track.stops, 1);
    NodeAssert.equal(h.port.closed, true);
    await capture.stop();
    await capture.start();
    await capture.resume();
    NodeAssert.equal(h.acquisitions(), 1);
  },
);
NodeTest.test(
  "stop during permission prompt releases tracks returned later without creating a context",
  async () => {
    const h = harness();
    const permission = deferred<MediaStream>();
    let contexts = 0;
    const capture = createPcmCapture({
      ...h.options,
      mediaDevices: { getUserMedia: () => permission.promise },
      createContext: () => {
        contexts++;
        return h.context as unknown as AudioContext;
      },
    });
    const start = capture.start();
    await capture.stop();
    permission.resolve(h.stream);
    await start;
    NodeAssert.equal(h.track.stops, 1);
    NodeAssert.equal(contexts, 0);
    NodeAssert.equal(capture.status, "stopped");
  },
);
NodeTest.test("stop during worklet setup closes context; no processor starts later", async () => {
  const h = harness();
  const module = deferred<void>();
  const entered = deferred<void>();
  let nodes = 0;
  h.context.audioWorklet.addModule = () => {
    entered.resolve();
    return module.promise;
  };
  const capture = createPcmCapture({
    ...h.options,
    createWorklet: () => {
      nodes++;
      return h.node as unknown as AudioWorkletNode;
    },
  });
  const start = capture.start();
  await entered.promise;
  await capture.stop();
  module.resolve();
  await start;
  NodeAssert.equal(h.context.closed, 1);
  NodeAssert.equal(h.track.stops, 1);
  NodeAssert.equal(nodes, 0);
});
NodeTest.test("failed worklet setup reports error and closes every acquired resource", async () => {
  const h = harness();
  h.context.audioWorklet.addModule = async () => {
    throw new Error("CSP blocked");
  };
  const capture = createPcmCapture(h.options);
  await NodeAssert.rejects(capture.start(), /CSP blocked/);
  NodeAssert.equal(h.track.stops, 1);
  NodeAssert.equal(h.context.closed, 1);
  NodeAssert.equal(h.errors.length, 1);
});
NodeTest.test("concurrent pause/stop drains final worklet PCM before cleaning up", async () => {
  const h = harness();
  const capture = createPcmCapture(h.options);
  await capture.start();
  h.port.tail = true;
  await Promise.all([capture.pause(), capture.stop()]);
  NodeAssert.equal(h.frames.length, 1);
  NodeAssert.equal(h.track.stops, 1);
});
NodeTest.test(
  "worklet emits real little-endian PCM and RMS, flushes partial frames, emits no fake paused samples",
  async () => {
    let Processor: new () => {
      port: { onmessage: (event: { data: unknown }) => void };
      process(inputs: number[][][]): boolean;
    };
    const sent: { type: string; pcm?: ArrayBuffer; rms?: number }[] = [];
    class Base {
      port = {
        onmessage: null,
        postMessage: (data: { type: string; pcm?: ArrayBuffer; rms?: number }) => sent.push(data),
      };
    }
    NodeVM.runInNewContext(
      await NodeFSP.readFile(new URL("../src/pcm-worklet.js", import.meta.url), "utf8"),
      {
        AudioWorkletProcessor: Base,
        registerProcessor: (_name: string, ctor: typeof Processor) => {
          Processor = ctor;
        },
        sampleRate: 16000,
        ArrayBuffer,
        DataView,
      },
    );
    const processor = new Processor!();
    processor.process([
      [
        [0.5, -0.5],
        [0.5, -0.5],
      ],
    ]);
    processor.port.onmessage({ data: { type: "pause", id: 1 } });
    const frame = sent.find((message) => message.type === "pcm")!;
    NodeAssert.equal(frame.rms, 0.5);
    NodeAssert.equal(new DataView(frame.pcm!).getInt16(0, true), 16383);
    NodeAssert.equal(new DataView(frame.pcm!).getInt16(2, true), -16384);
    processor.process([[[1, 1]]]);
    processor.port.onmessage({ data: { type: "flush", id: 2 } });
    NodeAssert.equal(sent.filter((message) => message.type === "pcm").length, 1);
  },
);
